// The private repository's clone, and managed clones of projects that hold blueprints. Everything
// happens inside `managedReposDir`; no path of the user's own is ever passed to Git here.
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  MenagerieError,
  SCHEMA_VERSION,
  canonicalJson,
  parseBlueprint,
  parseJsonText,
  parsePrivateConfig,
  parseProjectManifest,
  parseRepoUrl,
  parseSlug,
  parseWorkspacePublication,
  repoPaths
} from '../../core/model.ts'
import type { BotBlueprint, PrivateConfig, ValidationResult } from '../../core/model.ts'
import { normalizeBlueprint } from '../../core/plan.ts'
import type { Clock, ConfigRepoStatus, ConfigStore, RunOptions } from '../../core/ports.ts'
import { checkPath } from '../../security/allowlist.ts'
import type { AllowlistTarget } from '../../security/allowlist.ts'
import { assertNoSecrets, scanText } from '../../security/scanner.ts'
import { evaluatePrivatePushPolicy, inspectRepoVisibility } from '../../security/visibility.ts'
import {
  PROJECT_MANIFEST,
  SUPPORT_FILES,
  allowedPaths,
  blueprintFiles,
  privateFiles,
  readBlueprintFiles,
  readPrivateFiles,
  scanBlueprintTools,
  scanPrivateAddresses,
  scanRepoFiles
} from './files.ts'
import type { RepoFile } from './files.ts'
import { ManagedRepo, UNTRACKED, remoteHeads } from './repo.ts'
import type { ProcessRunner } from './runner.ts'

const GH_TIMEOUT_MS = 60_000
const PRIVATE: AllowlistTarget = { kind: 'private-repo' }

export type ConfigStoreDeps = {
  /** Absolute folder in the plugin's data directory. Everything in it belongs to Menagerie. */
  managedReposDir: string
  runner: ProcessRunner
  clock: Clock
  /** The user's answer to "is this repository private?", asked when GitHub cannot say. */
  isConfirmedPrivate: (repoUrl: string) => boolean | Promise<boolean>
}

export interface GitConfigStore extends ConfigStore {
  /** The private repository as of a commit it already has, e.g. a plan's `baseCommit`. */
  readAt(revision: string, options: RunOptions): Promise<ValidationResult<PrivateConfig> & {
    manifestMissing?: boolean
    missingSupport: string[]
  }>
}

function valid<T>(result: ValidationResult<T>, what: string): T {
  if (result.ok) return result.value
  throw new MenagerieError('invalid_input', `${what} is not valid: ${result.issues[0]?.message ?? 'unknown problem'}.`)
}

/** The last check before files are stored: allowed paths only, and no secrets. */
function assertPublishable(files: readonly RepoFile[], target: AllowlistTarget): void {
  for (const { path } of files) {
    const verdict = checkPath(path, target)
    if (verdict.verdict !== 'allowed') throw new MenagerieError('invalid_input', verdict.reason)
  }
  assertNoSecrets(scanRepoFiles(files))
}

/** Failures of the file system can quote paths and contents, so they are replaced. */
async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof MenagerieError) throw error
    throw new MenagerieError('io_failed', "Could not use Menagerie's own copy of the repository.")
  }
}

const isFolder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true

const githubRepo = (url: string) =>
  /^(?:https:\/\/(?:www\.)?github\.com(?::443)?\/|ssh:\/\/(?:[^@/]+@)?(?:ssh\.)?github\.com(?::\d+)?\/|[^@/]+@(?:ssh\.)?github\.com:\/?)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(
    url
  )?.[1] ?? null

export function createConfigStore(deps: ConfigStoreDeps): GitConfigStore {
  const { managedReposDir: root, runner } = deps
  if (!isAbsolute(root)) throw new MenagerieError('invalid_input', 'The managed folder must be a full path.')
  const privateDir = join(root, 'private')
  const privateAt = (dir: string) => new ManagedRepo(runner, join(dir, '.git'), dir)

  // One change at a time: they share the clones.
  let last: Promise<unknown> = Promise.resolve()
  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = last.then(() => guarded(operation))
    last = result.catch(() => {})
    return result
  }

  // --- Private repository -----------------------------------------------------------------------

  /** `head` is what this clone last agreed on with the remote, `remote` the last fetched commit. */
  async function openPrivate(options: RunOptions) {
    if (!isFolder(privateDir) || !isFolder(join(privateDir, '.git'))) return null
    const repo = privateAt(privateDir)
    const read = async (args: string[]) =>
      (await repo.must('read the local copy', args, options)).toString('utf8').trim()
    const url = await read(['config', '--get', 'remote.origin.url'])
    const branch = await read(['symbolic-ref', '--short', 'HEAD'])
    if (!parseRepoUrl(url).ok) throw new MenagerieError('invalid_config', 'Connect the private repository again.')
    return { repo, url, branch, tracking: `refs/remotes/origin/${branch}` }
  }
  type PrivateRepo = NonNullable<Awaited<ReturnType<typeof openPrivate>>>

  async function connected(options: RunOptions): Promise<PrivateRepo> {
    const opened = await openPrivate(options)
    if (!opened) throw new MenagerieError('not_configured', 'No private repository is connected on this computer.')
    return opened
  }

  async function commits({ repo, tracking }: PrivateRepo, options: RunOptions) {
    return { head: await repo.commitAt('HEAD', options), remote: await repo.commitAt(tracking, options) }
  }

  async function statusOf(opened: PrivateRepo, options: RunOptions): Promise<ConfigRepoStatus> {
    const { head, remote } = await commits(opened, options)
    const { repo } = opened
    return {
      path: privateDir,
      headCommit: head,
      ahead: head === null ? 0 : await repo.countCommits(remote, head, options),
      behind: remote === null ? 0 : await repo.countCommits(head, remote, options),
      dirty: await repo.isDirty(options)
    }
  }

  async function fetchPrivate({ repo, url }: PrivateRepo, options: RunOptions): Promise<void> {
    await repo.must(
      'download the private repository',
      ['fetch', '--quiet', '--no-tags', '--prune', '--no-recurse-submodules', '--', url, '+refs/heads/*:refs/remotes/origin/*'],
      options,
      { network: true }
    )
  }

  /** Where the clone stands compared to the remote. Rejects when histories have diverged. */
  async function compare(opened: PrivateRepo, options: RunOptions) {
    const { head, remote } = await commits(opened, options)
    const { repo } = opened
    if (head === remote) return { head, remote, behind: false }
    if (head === null) return { head, remote, behind: true }
    if (remote !== null) {
      if (await repo.isAncestor(head, remote, options)) return { head, remote, behind: true }
      if (await repo.isAncestor(remote, head, options)) return { head, remote, behind: false }
    }
    throw new MenagerieError(
      'conflict',
      'The private repository was changed in a way that does not follow from the copy on this computer. Connect it again.'
    )
  }

  function missingSupport(entries: readonly { path: string }[]) {
    return SUPPORT_FILES.filter(file => !entries.some(entry => entry.path === file.path))
  }

  async function loadPrivate(repo: ManagedRepo, tree: string, options: RunOptions, allowEmpty = false) {
    const entries = await repo.list(tree, null, options)
    const { allowed, issues } = allowedPaths(entries, PRIVATE)
    const marker = entries.find(entry => entry.path === repoPaths.manifest)
    const support = entries.filter(entry => SUPPORT_FILES.some(file => file.path === entry.path))
    const regular = support.every(entry => entry.type === 'file' && !entry.executable)
    const generated = !marker && regular && (await repo.load(support, options)).every(entry =>
      SUPPORT_FILES.some(file => file.path === entry.path && file.data.equals(entry.data)))
    if (allowEmpty && !marker && generated && (entries.length === 0 ||
        (support.length === SUPPORT_FILES.length && entries.length === support.length))) {
      const value: PrivateConfig = { manifest: { schemaVersion: SCHEMA_VERSION, kind: 'menagerie' }, projects: [], bots: [] }
      return { entries, files: [], result: { ok: true as const, value, manifestMissing: true } }
    }
    if (!marker) {
      issues.unshift({ path: repoPaths.manifest,
        message: 'Missing menagerie.json alongside other files. Restore the backup index from Git or choose an empty private repository.' })
      return { entries, files: [], result: { ok: false as const, issues } }
    }
    if (marker.executable || !regular || entries.some(({ path }) => {
      const root = path.split('/')[0].toLowerCase()
      return root === '.menagerie' || (path !== root &&
        (root === repoPaths.manifest || SUPPORT_FILES.some(file => file.path === root)))
    })) {
      issues.push({ path: repoPaths.manifest, message: 'Conflicting project or Git files. Choose a dedicated private backup repository.' })
    }
    const wanted = new Set(allowed)
    const files = await repo.load(entries.filter(({ path }) => wanted.has(path)), options)
    const result = readPrivateFiles(files)
    return {
      entries,
      files,
      result: issues.length === 0 ? result : { ok: false as const, issues: [...issues, ...(result.ok ? [] : result.issues)] }
    }
  }

  /** Refuses a tree that could not be read back, or that holds a secret. */
  async function assertPrivateTree(repo: ManagedRepo, tree: string, options: RunOptions): Promise<void> {
    const { entries, files, result } = await loadPrivate(repo, tree, options)
    if (!result.ok) {
      const [issue] = result.issues
      throw new MenagerieError('invalid_config', `The private repository has a problem: ${issue?.path} ${issue?.message}`)
    }
    const support = entries.filter(({ path }) => SUPPORT_FILES.some((file) => file.path === path))
    assertNoSecrets([
      ...scanRepoFiles([...files, ...(await repo.load(support, options))]),
      ...scanPrivateAddresses(result.value)
    ])
  }

  /** Stages `config` and updates the working folder. */
  async function writePrivate(repo: ManagedRepo, input: PrivateConfig, options: RunOptions) {
    const config = valid(parsePrivateConfig(input), 'The configuration')
    const files = privateFiles(config)
    assertPublishable(files, PRIVATE)
    assertNoSecrets(scanPrivateAddresses(config))

    const head = await repo.commitAt('HEAD', options)
    const existing = head ? await loadPrivate(repo, head, options, true) : null
    if (existing && !existing.result.ok) throw new MenagerieError('invalid_config', existing.result.issues[0].message)
    const before = existing ? existing.entries : []
    const kept = new Set(files.map(({ path }) => path))
    // Files Menagerie does not manage, such as a README, stay.
    const removed = allowedPaths(before, PRIVATE).allowed.filter((path) => !kept.has(path))
    const tree = await repo.buildTree(head, [...files, ...missingSupport(before)], removed, options)
    await assertPrivateTree(repo, tree, options)
    await repo.checkOut(tree, options)

    const describe = (entries: typeof before) =>
      new Map(entries.map(({ path, oid, type, executable }) => [path, `${type} ${executable} ${oid}`]))
    const old = describe(before)
    const now = describe(await repo.list(tree, null, options))
    const paths = [...new Set([...old.keys(), ...now.keys()])]
    return { changedPaths: paths.filter((path) => old.get(path) !== now.get(path)).sort() }
  }

  async function assertPrivateRemote(url: string, needsConfirmation: boolean, options: RunOptions): Promise<void> {
    const report = await inspectRepoVisibility(url, deps, options)
    // A cancelled check reports `unknown`.
    if (options.signal?.aborted) throw new MenagerieError('cancelled', 'Cancelled.')
    const confirmed = needsConfirmation && (await deps.isConfirmedPrivate(url)) === true
    const { decision, code, message } = evaluatePrivatePushPolicy(report, confirmed)
    if (decision === 'refuse') throw new MenagerieError(code, message)
    if (decision === 'confirm' && needsConfirmation) throw new MenagerieError('repo_visibility_unknown', message)
  }

  // --- Workspace repositories -------------------------------------------------------------------

  /** Fetches only the newest commit of one branch into a bare clone kept for this address. */
  async function fetchWorkspace(url: string, branch: string, tip: string, options: RunOptions) {
    const dir = join(root, `workspace-${createHash('sha256').update(url).digest('hex').slice(0, 24)}.git`)
    const repo = new ManagedRepo(runner, dir, null)
    const ref = 'refs/menagerie/base'
    const download = async () => {
      if (!isFolder(dir)) await repo.init('menagerie-unused', tip.length === 64, options)
      await repo.must(
        "download the project's repository",
        ['fetch', '--quiet', '--no-tags', '--depth=1', '--no-recurse-submodules', '--', url, `+refs/heads/${branch}:${ref}`],
        options,
        { network: true }
      )
    }
    const existed = isFolder(dir)
    try {
      await download()
    } catch (error) {
      // The clone only holds downloads, so one that broke, e.g. in a crash, is made again.
      const mayBeBroken = error instanceof MenagerieError && error.code === 'git_failed' && !error.retryable
      if (!existed || !mayBeBroken) throw error
      await rm(dir, { recursive: true, force: true })
      await download()
    }
    const commit = await repo.commitAt(ref, options)
    if (commit === null) throw new MenagerieError('git_failed', "Could not read the project's repository.")
    return { repo, commit }
  }

  async function projectManifestMissing(repo: ManagedRepo, revision: string, options: RunOptions, readOnly = false) {
    const root = await repo.must('inspect the project', ['ls-tree', '-z', '--name-only', revision], options)
    const names = root.toString('utf8').split('\0')
    // A project can contain source code under bots/<name>/memory/. Only inspect names,
    // never load private notes, bindings or backup blueprints into the project snapshot.
    const privateBots = names.includes('bots') && (await repo.list(revision, 'bots', options))
      .some(({ path, type }) => {
        if (/^bots\/[^/]+\/(binding\.json|MEMORY\.md|blueprint\/bot\.json)$/i.test(path)) return true
        if (!/^bots\/[^/]+\/memory(?:\/|$)/i.test(path)) return false
        // Only publication needs to classify ordinary files outside the blueprint.
        if (type !== 'file') return true
        return !readOnly && !/\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|rb|php|c|cpp|h|cs|swift)$/i.test(path)
      })
    if (privateBots || names.some(name => name.toLowerCase() === repoPaths.manifest)) {
      throw new MenagerieError('invalid_config', 'This looks like a private backup. Choose a separate project.')
    }
    if (names.some(name => name.toLowerCase() === '.menagerie' && name !== '.menagerie')) {
      throw new MenagerieError('invalid_config', 'A project path conflicts with .menagerie. Check its spelling.')
    }
    const entries = await repo.list(revision, '.menagerie', options)
    const conflicts = entries.filter(({ path }) => path.toLowerCase().split('/')[1] === repoPaths.manifest)
    if (!conflicts.length) return true
    const [entry] = conflicts
    if (conflicts.length !== 1 || entry.path !== PROJECT_MANIFEST.path || entry.type !== 'file' || entry.executable ||
        !parseJsonText((await repo.load(conflicts, options))[0].data.toString('utf8'), parseProjectManifest).ok) {
      throw new MenagerieError('invalid_config',
        'Check .menagerie/menagerie.json. Expected a regular project index with schemaVersion 1 and kind menagerie-project.')
    }
    return false
  }

  async function loadBlueprint(repo: ManagedRepo, revision: string, slug: string, options: RunOptions) {
    const folder = repoPaths.workspaceBlueprint(slug)
    const all = await repo.list(revision, '.menagerie', options)
    // Something that is not a folder in its place also counts, so that it is refused.
    const entries = all.filter(({ path }) => path.startsWith(`${folder}/`) || `${folder}/`.startsWith(`${path}/`))
    if (entries.length === 0) return null
    const { allowed, issues } = allowedPaths(entries, { kind: 'workspace-blueprint', botSlug: slug })
    const blocked = entries.some(({ path }) => !path.startsWith(`${folder}/`))
    if (blocked) {
      issues.push({ path: folder, message: 'must be a folder' })
    }
    const wanted = new Set(allowed)
    const files = await repo.load(entries.filter(({ path }) => wanted.has(path)), options)
    const result = readBlueprintFiles(files, folder, slug)
    return {
      allowed,
      /** The folder, or one it is in, is a file or a link. */
      blocked,
      result: issues.length === 0 ? result : { ok: false as const, issues: [...issues, ...(result.ok ? [] : result.issues)] }
    }
  }

  /** null when it could not be opened: the branch is already pushed, so that is not a failure. */
  async function openPullRequest(
    url: string,
    { branch, baseRef, title, body }: { branch: string; baseRef: string; title: string; body: string },
    options: RunOptions
  ): Promise<string | null> {
    const repo = githubRepo(url)
    if (repo === null) return null
    try {
      const { exitCode, stdout } = await runner.run(
        {
          command: 'gh',
          args: [
            'pr', 'create', '--repo', repo, '--head', branch, '--base', baseRef, '--title', title,
            '--body', body
          ],
          env: { GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
          cwd: root,
          timeoutMs: GH_TIMEOUT_MS
        },
        options
      )
      const address = stdout.trim().split(/\s+/).at(-1) ?? ''
      return exitCode === 0 && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/i.test(address) ? address : null
    } catch {
      return null
    }
  }

  return {
    status: () =>
      guarded(async () => {
        const opened = await openPrivate(UNTRACKED)
        return opened && statusOf(opened, UNTRACKED)
      }),

    /** Always makes a new clone, which also repairs a broken one. Nothing is pushed yet. */
    connect: (repoUrl, options) =>
      exclusive(async () => {
        const url = valid(parseRepoUrl(repoUrl), 'The repository address')
        await assertPrivateRemote(url, false, options)
        await mkdir(root, { recursive: true, mode: 0o700 })
        const { defaultBranch, heads } = await remoteHeads(runner, root, url, options)
        const branch = defaultBranch ?? (heads.size === 1 ? [...heads.keys()][0] : heads.size === 0 ? 'main' : undefined)
        if (branch === undefined) throw new MenagerieError('not_found', 'The repository has no default branch.')

        const fresh = join(root, 'private.new')
        await rm(fresh, { recursive: true, force: true })
        try {
          const repo = privateAt(fresh)
          await repo.init(branch, heads.get(branch)?.length === 64, options)
          await repo.must('prepare a local copy of the repository', ['config', 'remote.origin.url', url], options)
          const tracking = `refs/remotes/origin/${branch}`
          await fetchPrivate({ repo, url, branch, tracking }, options)
          const remote = await repo.commitAt(tracking, options)
          if (remote === null) {
            await writePrivate(
              repo,
              { manifest: { schemaVersion: SCHEMA_VERSION, kind: 'menagerie' }, projects: [], bots: [] },
              options
            )
          } else {
            const { result } = await loadPrivate(repo, remote, options, true)
            if (!result.ok) throw new MenagerieError('invalid_config',
              `Check the private backup repository. ${result.issues[0].path} ${result.issues[0].message}`)
            await repo.checkOut(remote, options)
            await repo.setRef(`refs/heads/${branch}`, remote, options)
          }
          await rm(privateDir, { recursive: true, force: true })
          await rename(fresh, privateDir)
        } finally {
          await rm(fresh, { recursive: true, force: true })
        }
        return statusOf(await connected(options), options)
      }),

    /** Changes that `write` staged are dropped when there is something newer to move to. */
    pull: (options) =>
      exclusive(async () => {
        const opened = await connected(options)
        await fetchPrivate(opened, options)
        const { remote, behind } = await compare(opened, options)
        if (behind && remote !== null) {
          await opened.repo.checkOut(remote, options)
          await opened.repo.setRef(`refs/heads/${opened.branch}`, remote, options)
        }
        return statusOf(opened, options)
      }),

    /** What is staged: the last `write`, or else the current commit. Edits by hand do not count. */
    read: () =>
      guarded(async () => {
        const { repo } = await connected(UNTRACKED)
        return (await loadPrivate(repo, await repo.stagedTree(UNTRACKED), UNTRACKED, true)).result
      }),

    readAt: (revision, options) =>
      guarded(async () => {
        const { repo } = await connected(options)
        const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision) ? await repo.commitAt(revision, options) : null
        if (commit === null) throw new MenagerieError('not_found', 'The private repository has no such version.')
        const { entries, result } = await loadPrivate(repo, commit, options, true)
        return { ...result, missingSupport: missingSupport(entries).map(file => file.path) }
      }),

    /** `changedPaths` compares with the current commit, so it lists what `publish` would save. */
    write: (config) =>
      exclusive(async () => writePrivate((await connected(UNTRACKED)).repo, config, UNTRACKED)),

    /**
     * `plan_stale` when the remote has newer commits, `conflict` when histories diverged. The
     * branch here moves only after the push, so a refused publish leaves no commit behind.
     */
    publish: (message, options) =>
      exclusive(async () => {
        if (message.trim() === '') throw new MenagerieError('invalid_input', 'A description of the change is needed.')
        assertNoSecrets(scanText('commit-message', message))
        const opened = await connected(options)
        const { repo, url, branch, tracking } = opened
        await fetchPrivate(opened, options)
        const { head, remote, behind } = await compare(opened, options)
        if (behind) {
          throw new MenagerieError('plan_stale', 'The private repository has newer changes. Review a new plan.')
        }
        const tree = await repo.stagedTree(options)
        await assertPrivateTree(repo, tree, options)
        const unchanged = head !== null && (await repo.treeOf(head, options)) === tree
        const commit = unchanged ? head : await repo.commit(tree, head, message, options)
        if (commit === remote) return { commit }

        await assertPrivateRemote(url, true, options)
        await repo.scanUnpushed(remote, commit, options)
        await repo.push(url, commit, branch, options)
        await repo.setRef(tracking, commit, UNTRACKED)
        await repo.setRef(`refs/heads/${branch}`, commit, UNTRACKED)
        return { commit }
      }),

    readWorkspaceBlueprint: (source, options) =>
      exclusive(async () => {
        const url = valid(parseRepoUrl(source.repoUrl), 'The repository address')
        const slug = source.path.split('/').at(-1) ?? ''
        if (!parseSlug(slug).ok || source.path !== repoPaths.workspaceBlueprint(slug)) {
          throw new MenagerieError('invalid_input', "This is not a bot blueprint folder.")
        }
        await mkdir(root, { recursive: true, mode: 0o700 })
        const { defaultBranch, heads } = await remoteHeads(runner, root, url, options)
        const baseRef = source.baseRef ?? defaultBranch
        const tip = baseRef === null ? undefined : heads.get(baseRef)
        if (baseRef === null || tip === undefined) {
          throw new MenagerieError('not_found', "The project's repository does not have this branch.")
        }
        const { repo, commit } = await fetchWorkspace(url, baseRef, tip, options)
        const loaded = await loadBlueprint(repo, commit, slug, options)
        return {
          baseRef, workspaceBaseRevision: commit, blueprint: loaded && loaded.result,
          projectManifestMissing: await projectManifestMissing(repo, commit, options, source.readOnly)
        }
      }),

    publishWorkspaceBlueprint: (input, inputBlueprint, options) =>
      exclusive(async () => {
        const publication = valid(parseWorkspacePublication(input), 'The publication')
        const blueprint: BotBlueprint = valid(parseBlueprint(inputBlueprint), 'The bot blueprint')
        const { botSlug, repoUrl: url, path: folder, baseRef, workspaceBaseRevision: base, branch } = publication
        if (blueprint.manifest.slug !== botSlug || branch === baseRef) {
          throw new MenagerieError('invalid_input', 'The publication does not match the bot blueprint.')
        }
        const files = blueprintFiles(folder, blueprint)
        assertPublishable([PROJECT_MANIFEST, ...files], { kind: 'workspace-blueprint', botSlug })
        assertNoSecrets(scanBlueprintTools(folder, blueprint))

        const stale = () =>
          new MenagerieError('plan_stale', "The project's repository has newer changes. Review a new plan.")
        await mkdir(root, { recursive: true, mode: 0o700 })
        const { defaultBranch, heads } = await remoteHeads(runner, root, url, options)
        if (heads.get(baseRef) !== base) throw stale()
        if (heads.has(branch) || branch === defaultBranch) {
          throw new MenagerieError('conflict', 'The branch for this pull request already exists. Review a new plan.')
        }
        const { repo, commit: fetched } = await fetchWorkspace(url, baseRef, base, options)
        if (fetched !== base) throw stale()

        const kept = new Set(files.map((file) => file.path))
        const before = await loadBlueprint(repo, base, botSlug, options)
        if (before?.blocked) {
          throw new MenagerieError('invalid_config', "The project's bot blueprint folder is a file or a link, so it was left alone.")
        }
        if (before && !before.result.ok) throw new MenagerieError('invalid_config', before.result.issues[0].message)
        const missing = await projectManifestMissing(repo, base, options)
        const unchanged = before?.result.ok &&
          canonicalJson(normalizeBlueprint(before.result.value)) === canonicalJson(normalizeBlueprint(blueprint))
        const removed = unchanged ? [] : (before?.allowed ?? []).filter((path) => !kept.has(path))
        const writes = unchanged ? [] : files
        if (missing) writes.push(PROJECT_MANIFEST)
        const baseTree = await repo.treeOf(base, options)
        const tree = writes.length ? await repo.buildTree(base, writes, removed, options) : baseTree
        if (tree === baseTree) {
          throw new MenagerieError('invalid_input', 'The project already has this bot blueprint, so there is nothing to publish.')
        }
        // Also catches files already there that must not be, such as a MEMORY.md.
        const after = (await loadBlueprint(repo, tree, botSlug, options))?.result
        if (!after || !after.ok) {
          const reason = after?.issues[0]?.message ?? 'it is missing'
          throw new MenagerieError('invalid_config', `The project's bot blueprint folder has a problem: ${reason}`)
        }
        const title = unchanged ? 'Add the Menagerie project index' : `Publish the ${botSlug} bot blueprint`
        const body = unchanged
          ? `Adds only ${repoPaths.projectManifest}. The existing bot blueprint stays unchanged.`
          : `Publishes the shared blueprint for ${botSlug}.${missing ? ` Adds ${repoPaths.projectManifest}.` : ''}`
        const commit = await repo.commit(tree, base, title, options)
        await repo.scanUnpushed(base, commit, options)
        await repo.push(url, commit, branch, options)
        return { branch, commit, prUrl: await openPullRequest(url, { branch, baseRef, title, body }, options) }
      })
  }
}
