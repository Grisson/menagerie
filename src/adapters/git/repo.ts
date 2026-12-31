// Git plumbing for the clones Menagerie manages. Commits are built from objects and a throwaway
// index, so no hook, filter, link or stray file in a working folder can change what is committed.
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MenagerieError } from '../../core/model.ts'
import type { RunOptions } from '../../core/ports.ts'
import type { DiscoveredFile } from '../../security/allowlist.ts'
import { assertNoSecrets, scanDiff } from '../../security/scanner.ts'
import type { RepoFile } from './files.ts'
import { gitFailure } from './runner.ts'
import type { ExecResult, ProcessRunner } from './runner.ts'

const LOCAL_TIMEOUT_MS = 60_000
const NETWORK_TIMEOUT_MS = 5 * 60_000

/** For steps that must finish even if the job is cancelled. */
export const UNTRACKED: RunOptions = { signal: null, onSpawn: null }

// Only commands that talk to a server need the user's own Git settings (sign-in, proxy, SSH).
// Elsewhere those settings could hide part of a diff from the scanner.
const LOCAL_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_NO_REPLACE_OBJECTS: '1'
} as const

const SAFE_CONFIG = [
  'core.hooksPath=/dev/null',
  'core.attributesFile=/dev/null',
  'core.fsmonitor=false',
  // Neither may leave a process running in the background.
  'gc.auto=0',
  'maintenance.auto=false'
].flatMap((setting) => ['-c', setting])

export type TreeEntry = DiscoveredFile & { oid: string; executable: boolean }

export type RemoteHeads = {
  /** The branch the remote's HEAD names, when that branch exists. */
  defaultBranch: string | null
  /** Branch name to commit. */
  heads: Map<string, string>
}

type GitCall = {
  network?: boolean
  input?: string | Buffer
  env?: Record<string, string>
  cwd?: string
}

export class ManagedRepo {
  readonly gitDir: string
  readonly workTree: string | null
  readonly #runner: ProcessRunner

  /** `workTree` null means a bare clone. */
  constructor(runner: ProcessRunner, gitDir: string, workTree: string | null) {
    this.#runner = runner
    this.gitDir = gitDir
    this.workTree = workTree
  }

  /** Resolves for any exit code. */
  try(args: readonly string[], options: RunOptions, call: GitCall = {}): Promise<ExecResult> {
    return this.#runner.exec(
      {
        command: 'git',
        args: [...SAFE_CONFIG, ...args],
        env: {
          ...(call.network ? {} : LOCAL_ENV),
          // Named outright, so Git never searches upwards and finds a repository of the user's.
          GIT_DIR: this.gitDir,
          ...(this.workTree === null ? {} : { GIT_WORK_TREE: this.workTree }),
          ...call.env
        },
        cwd: call.cwd ?? this.workTree ?? this.gitDir,
        timeoutMs: call.network ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS,
        ...(call.input === undefined ? {} : { input: call.input })
      },
      options
    )
  }

  /** `action` completes "Could not ..." when Git fails. */
  async must(action: string, args: readonly string[], options: RunOptions, call: GitCall = {}): Promise<Buffer> {
    const { exitCode, stdout, stderr } = await this.try(args, options, call)
    if (exitCode !== 0) throw gitFailure(action, stderr)
    return stdout
  }

  async #line(action: string, args: readonly string[], options: RunOptions, call: GitCall = {}): Promise<string> {
    return (await this.must(action, args, options, call)).toString('utf8').trim()
  }

  async init(branch: string, sha256: boolean, options: RunOptions): Promise<void> {
    await mkdir(this.workTree ?? this.gitDir, { recursive: true, mode: 0o700 })
    await this.must(
      'prepare a local copy of the repository',
      [
        'init',
        '--quiet',
        // No hooks or settings from the user's template.
        '--template=',
        `--object-format=${sha256 ? 'sha256' : 'sha1'}`,
        `--initial-branch=${branch}`,
        // GIT_DIR and GIT_WORK_TREE already say where.
        ...(this.workTree === null ? ['--bare'] : [])
      ],
      options
    )
    // Links in the repository become plain files, so nothing here points outside the folder.
    await this.must('prepare a local copy of the repository', ['config', 'core.symlinks', 'false'], options)
  }

  /** The commit `ref` points to, or null when it does not exist. */
  async commitAt(ref: string, options: RunOptions): Promise<string | null> {
    const { exitCode, stdout } = await this.try(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
      options
    )
    return exitCode === 0 ? stdout.toString('utf8').trim() : null
  }

  async isAncestor(ancestor: string, commit: string, options: RunOptions): Promise<boolean> {
    const { exitCode, stderr } = await this.try(['merge-base', '--is-ancestor', ancestor, commit], options)
    if (exitCode > 1) throw gitFailure('compare versions of the repository', stderr)
    return exitCode === 0
  }

  /** Commits reachable from `to` but not from `from`. */
  async countCommits(from: string | null, to: string, options: RunOptions): Promise<number> {
    const range = from === null ? to : `${from}..${to}`
    return Number(await this.#line('read the history', ['rev-list', '--count', range, '--'], options))
  }

  treeOf(revision: string, options: RunOptions): Promise<string> {
    return this.#line('read the repository', ['rev-parse', '--verify', `${revision}^{tree}`], options)
  }

  /** What is staged, as a tree. */
  stagedTree(options: RunOptions): Promise<string> {
    return this.#line('read the prepared changes', ['write-tree'], options)
  }

  async isDirty(options: RunOptions): Promise<boolean> {
    return (await this.must('check the local copy', ['status', '--porcelain', '-z'], options)).length > 0
  }

  /** Every file in the tree, or only those in `folder` (or at that path). */
  async list(revision: string, folder: string | null, options: RunOptions): Promise<TreeEntry[]> {
    const output = await this.must(
      'read the repository',
      ['ls-tree', '-r', '-z', '--full-tree', revision, ...(folder === null ? [] : ['--', folder])],
      options
    )
    return output
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [, mode, oid = '', path = ''] = /^(\d+) \w+ ([0-9a-f]+)\t([^]*)$/.exec(line) ?? []
        const type = mode === '120000' ? 'symlink' : mode === '100644' || mode === '100755' ? 'file' : 'other'
        return { path, type, oid, executable: mode === '100755' }
      })
  }

  async load(entries: readonly TreeEntry[], options: RunOptions): Promise<RepoFile[]> {
    if (entries.length === 0) return []
    const output = await this.must('read the repository', ['cat-file', '--batch'], options, {
      input: entries.map(({ oid }) => `${oid}\n`).join('')
    })
    let at = 0
    return entries.map(({ path, oid, executable }) => {
      const end = output.indexOf('\n', at)
      const [id, type, size] = output.toString('utf8', at, end).split(' ')
      const start = end + 1
      at = start + Number(size) + 1
      if (end < 0 || id !== oid || type !== 'blob' || !(at <= output.length)) {
        throw gitFailure('read the repository', '')
      }
      return { path, data: output.subarray(start, at - 1), executable }
    })
  }

  /** Stores the files, already scanned, and returns `base` with them added and `removed` gone. */
  async buildTree(
    base: string | null,
    files: readonly RepoFile[],
    removed: readonly string[],
    options: RunOptions
  ): Promise<string> {
    const stage = join(this.gitDir, 'menagerie-stage')
    const action = 'prepare the files'
    // A crash can leave one behind.
    await rm(stage, { recursive: true, force: true })
    await mkdir(stage, { mode: 0o700 })
    try {
      for (const [i, { data }] of files.entries()) await writeFile(join(stage, String(i)), data, { mode: 0o600 })
      const oids = (
        await this.#line(action, ['hash-object', '-w', '--no-filters', '--stdin-paths'], options, {
          input: files.map((_, i) => `${join(stage, String(i))}\n`).join('')
        })
      ).split('\n')
      const env = { GIT_INDEX_FILE: join(stage, 'index') }
      await this.must(action, ['read-tree', base ?? '--empty'], options, { env })
      // Removals first, so a file can take the place of a folder and the other way round.
      const lines = [
        ...removed.map((path) => `0 ${'0'.repeat(oids[0]?.length ?? 40)}\t${path}\0`),
        ...files.map(({ path, executable }, i) => `${executable ? '100755' : '100644'} ${oids[i]}\t${path}\0`)
      ]
      await this.must(action, ['update-index', '-z', '--index-info'], options, { env, input: lines.join('') })
      return await this.#line(action, ['write-tree'], options, { env })
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }

  /** Makes the staged files and the working folder match a tree. */
  async checkOut(revision: string, options: RunOptions): Promise<void> {
    await this.must('update the local copy', ['read-tree', '--reset', '-u', revision], options)
  }

  /** Creates a commit without moving any branch to it. */
  async commit(tree: string, parent: string | null, message: string, options: RunOptions): Promise<string> {
    // Signed with the user's own name when Git has one.
    const setting = async (name: string) => {
      const { exitCode, stdout } = await this.try(['config', '--get', name], options, { network: true })
      return (exitCode === 0 && stdout.toString('utf8').trim()) || null
    }
    const name = (await setting('user.name')) ?? 'Menagerie'
    const email = (await setting('user.email')) ?? 'menagerie@localhost'
    return this.#line(
      'commit the changes',
      ['commit-tree', tree, ...(parent === null ? [] : ['-p', parent]), '-F', '-'],
      options,
      {
        input: `${message}\n`,
        env: {
          GIT_AUTHOR_NAME: name,
          GIT_AUTHOR_EMAIL: email,
          GIT_COMMITTER_NAME: name,
          GIT_COMMITTER_EMAIL: email
        }
      }
    )
  }

  async setRef(ref: string, commit: string, options: RunOptions): Promise<void> {
    await this.must('update the local copy', ['update-ref', ref, commit], options)
  }

  /**
   * Scans each commit a push would publish, one by one: a secret that a later commit removed again
   * would still be published.
   */
  async scanUnpushed(remote: string | null, commit: string, options: RunOptions): Promise<void> {
    const count = await this.countCommits(remote, commit, options)
    const diff = (
      await this.must(
        'check the changes for secrets',
        [
          // Otherwise the first commit's files are left out for people who turned this off.
          '-c',
          'log.showRoot=true',
          'log',
          '-p',
          '-m',
          '--text',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          // A renamed file is shown in full.
          '--no-renames',
          '--pretty=fuller',
          remote === null ? commit : `${remote}..${commit}`,
          '--'
        ],
        options
      )
    ).toString('utf8')
    // `-m` repeats a merge once per parent. Message and file lines never start at the margin.
    const seen = new Set(Array.from(diff.matchAll(/^commit ([0-9a-f]{40,64})\b/gm), ([, id]) => id))
    if (seen.size !== count || (count > 0 && !diff.endsWith('\n'))) {
      throw new MenagerieError('git_failed', 'Could not check every change for secrets, so nothing was pushed.')
    }
    assertNoSecrets(scanDiff(diff))
  }

  /** Never forced: the server refuses anything that is not a fast-forward. */
  async push(url: string, commit: string, branch: string, options: RunOptions): Promise<void> {
    const { exitCode, stdout, stderr } = await this.try(
      [
        '-c',
        'push.pushOption=',
        'push',
        '--porcelain',
        '--no-force',
        '--no-follow-tags',
        '--no-signed',
        '--recurse-submodules=no',
        '--',
        url,
        `${commit}:refs/heads/${branch}`
      ],
      options,
      { network: true }
    )
    if (exitCode === 0) return
    if (/^!.*\[rejected\]/m.test(stdout.toString('utf8'))) {
      throw new MenagerieError('conflict', 'The repository changed while saving, so nothing was pushed. Review a new plan.')
    }
    throw gitFailure('push to the repository', stderr)
  }
}

export async function remoteHeads(
  runner: ProcessRunner,
  cwd: string,
  url: string,
  options: RunOptions
): Promise<RemoteHeads> {
  const { exitCode, stdout, stderr } = await runner.exec(
    {
      command: 'git',
      args: ['ls-remote', '--symref', '--', url, 'HEAD', 'refs/heads/*'],
      // No repository's settings apply.
      env: { GIT_DIR: '/dev/null' },
      cwd,
      timeoutMs: NETWORK_TIMEOUT_MS
    },
    options
  )
  if (exitCode !== 0) throw gitFailure('reach the repository', stderr)
  const heads = new Map<string, string>()
  let head: string | null = null
  for (const line of stdout.toString('utf8').split('\n')) {
    const symbolic = /^ref: refs\/heads\/(.+)\tHEAD$/.exec(line)?.[1]
    if (symbolic !== undefined) head = symbolic
    const [, commit, branch] = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(line) ?? []
    if (commit !== undefined && branch !== undefined) heads.set(branch, commit)
  }
  return { defaultBranch: head !== null && heads.has(head) ? head : null, heads }
}
