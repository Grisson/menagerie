import { join } from 'node:path'
import { ManagedRepo } from '../adapters/git/repo.ts'
import { homedir } from 'node:os'
import { readProjectBlueprint } from '../adapters/git/project-blueprints.ts'
import { inspectCheckout } from '../adapters/git/projects.ts'
import { PROJECT_MANIFEST, SUPPORT_FILES, allowedPaths, blueprintFiles, privateFiles, scanBlueprintTools, scanPrivateAddresses,
  scanRepoFiles, type RepoFile } from '../adapters/git/files.ts'
import { MenagerieError, planDigest, repoPaths, type BotSource, type PlanRequest, type PrivateBot } from '../core/model.ts'
import { findPathCollisions, resolveProjectPath, type Platform } from '../core/paths.ts'
import { createPlan, type ProjectBlueprintInput, type ExistingFolderInfo, type WorkspaceSourceSnapshot } from '../core/plan.ts'
import { remotesEqual } from '../core/remotes.ts'
import type { LocalBotFiles, OrcaBot } from '../core/ports.ts'
import type { AllowlistTarget } from '../security/allowlist.ts'
import type { SecretFinding } from '../security/scanner.ts'
import type { BackupFolderStatus } from '../protocol.ts'
import { backupFolder, unsafe } from './backup.ts'
import { valid, type Runtime } from './runtime.ts'

const platform = process.platform as Platform
const homeDir = homedir()

export function matchBot(bot: PrivateBot, bots: readonly OrcaBot[], r: Runtime, name = bot.blueprint?.manifest.name) {
  const id = r.host.localState.bots.find(item => item.slug === bot.binding.slug)?.orcaBotId
  const matches = bots.filter(item => item.name.toLowerCase() === name?.toLowerCase())
  return bots.find(item => item.id === id) ?? (matches.length === 1 ? matches[0] : null)
}

// A failed push can leave a staged tree. Only HEAD represents a published snapshot.
// An unborn HEAD has just the empty configuration, even after a cancelled first save.
export async function configuration(r: Runtime, head: string | null) {
  if (head) return r.store.readAt(head, r.options)
  return { ok: true as const, manifestMissing: true, missingSupport: SUPPORT_FILES.map(file => file.path), value: {
    manifest: { schemaVersion: 1 as const, kind: 'menagerie' as const }, projects: [], bots: []
  } }
}

export function bareBranch(ref: string) {
  return ref.replace(/^(?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)/, '')
}

export type FolderApproval = { snapshot: BackupFolderStatus; update: boolean }

export async function prepare(r: Runtime, request: PlanRequest, shortId: string,
  approvedFolder: FolderApproval | null = null) {
  const { settings, url, cli, store, options, host } = r
  const standalone = request.kind === 'import-blueprint' || request.kind === 'publish-blueprint'
  if (standalone) {
    const issue = r.settingsIssues.find(item => item.path === '$.orcaCliPath')
    if (issue) throw new MenagerieError('invalid_input', issue.message)
  } else {
    if (!url) throw new MenagerieError('not_configured', 'Check the private repository URL and settings.')
    if (r.settingsIssues.length) throw new MenagerieError('invalid_input', r.settingsIssues[0].message)
  }
  const confirm = !standalone && !!url && await r.privacy(url)
  let repoStatus = standalone ? null : await store.status()
  if (!standalone && !repoStatus && request.kind !== 'connect') throw new MenagerieError('not_configured', 'Connect first.')
  if (repoStatus && request.kind !== 'connect') {
    repoStatus = await store.pull(options)
    // Ignore only Menagerie's staged changes. Refuse edits outside the index.
    if (repoStatus.dirty) {
      const repo = new ManagedRepo(r.runner, join(repoStatus.path, '.git'), repoStatus.path)
      const diff = await repo.try(['status', '--porcelain', '-z', '--no-renames'], options)
      if (!diff.exitCode && diff.stdout.toString().split('\0').every(row => !row || row[1] === ' ')) {
        repoStatus = { ...repoStatus, dirty: false }
      }
    }
  }
  const current = repoStatus ? await configuration(r, repoStatus.headCommit) : null
  const remoteConfig = current ? valid(current) : null
  const privateManifestMissing = current?.manifestMissing ?? false
  const orcaRepos = request.kind === 'connect' && !settings.backupParentDir ? [] : await cli.listRepos()
  const orcaBots = request.kind === 'connect' ? [] : await cli.listBots()
  const localBotFiles: Record<string, LocalBotFiles | null> = Object.create(null)
  const localBotTools: Record<string, string[]> = Object.create(null)
  const workspaceSources: Record<string, WorkspaceSourceSnapshot> = Object.create(null)
  const existingWorkspaceSources: Record<string, WorkspaceSourceSnapshot | null> = Object.create(null)
  const existingFolders: Record<string, ExistingFolderInfo> = Object.create(null)
  const targets = new Map<string, string>()
  const botIds = new Map<string, string>()

  function checkProject(urlToShare: string) {
    if (url && remotesEqual(url, urlToShare)) {
      throw new MenagerieError('conflict', 'Choose a project separate from your private backup repository.')
    }
  }

  async function readWorkspace(source: BotSource): Promise<WorkspaceSourceSnapshot | null> {
    if (source.kind !== 'workspace') return null
    const project = remoteConfig?.projects.find(item => item.slug === source.projectSlug)
    const selected = request.kind === 'save' && request.projects.find(item => item.slug === source.projectSlug)
    const repoUrl = project?.repoUrl ?? (selected && orcaRepos.find(item => item.id === selected.orcaRepoId)?.remoteUrl)
    if (!repoUrl) return null
    checkProject(repoUrl)
    const snapshot = await store.readWorkspaceBlueprint({ repoUrl, baseRef: project?.baseRef ?? null,
      path: source.path, readOnly: request.kind === 'restore' }, options)
    return { ...snapshot, shortId, blueprint: snapshot.blueprint && valid(snapshot.blueprint) }
  }

  async function workspace(slug: string, source: BotSource) {
    const snapshot = await readWorkspace(source)
    if (snapshot) workspaceSources[slug] = snapshot
  }

  let projectBlueprint: ProjectBlueprintInput | null = null
  let knownBotOwners: Record<string, string[]> | null = null
  if (request.kind === 'import-blueprint') {
    const { repoUrl, botSlug } = request
    const baseRef = request.baseRef
    checkProject(repoUrl)
    const matches = orcaRepos.filter(repo => repo.kind === 'git' && repo.remoteUrl && remotesEqual(repo.remoteUrl, repoUrl))
    if (matches.length !== 1) throw new MenagerieError('conflict', 'Choose a project registered exactly once in Orca.')
    const { manifest, soul, skills } = await readProjectBlueprint({
      projectPath: matches[0].path, repoUrl, baseRef, botSlug, runner: r.git
    }).catch(error => {
      if (error instanceof MenagerieError && error.code === 'invalid_config') {
        throw new MenagerieError('conflict', 'The bot blueprint is missing or invalid. Check the project branch.')
      }
      throw error
    })
    projectBlueprint = { repoUrl, baseRef, botSlug, blueprint: { manifest, soul, skills } }
    knownBotOwners = await r.knownBotOwners()
    const bots = orcaBots.filter(bot => bot.name.toLowerCase() === manifest.name.toLowerCase())
    if (bots.length === 1 && !(knownBotOwners[bots[0].id] ?? []).some(slug => slug !== botSlug)) {
      botIds.set(botSlug, bots[0].id)
      localBotTools[bots[0].id] = await cli.listBotToolNames(bots[0].name)
    }
  } else if (request.kind === 'publish-blueprint') {
    const { projectRepoUrl, baseRef, botSlug, bot } = request
    checkProject(projectRepoUrl)
    const snapshot = await store.readWorkspaceBlueprint({
      repoUrl: projectRepoUrl,
      baseRef,
      path: repoPaths.workspaceBlueprint(botSlug)
    }, options)
    workspaceSources[botSlug] = {
      ...snapshot,
      shortId,
      blueprint: snapshot.blueprint && valid(snapshot.blueprint)
    }
    botIds.set(botSlug, bot.orcaBotId)
  } else if (request.kind === 'save') {
    for (const bot of request.bots) {
      if (bot.source.kind === 'workspace') {
        await workspace(bot.slug, bot.source)
      }
      const existing = remoteConfig?.bots.find(item => item.binding.slug === bot.slug)
      if (existing?.binding.source.kind === 'workspace') {
        const sameSource =
          bot.source.kind === 'workspace' &&
          existing.binding.source.projectSlug === bot.source.projectSlug &&
          existing.binding.source.path === bot.source.path
        if (sameSource) {
          if (workspaceSources[bot.slug]) existingWorkspaceSources[bot.slug] = workspaceSources[bot.slug]
        } else {
          existingWorkspaceSources[bot.slug] = await readWorkspace(existing.binding.source)
        }
      }
      botIds.set(bot.slug, bot.orcaBotId)
    }
  } else if (request.kind === 'restore' && remoteConfig) {
    for (const project of remoteConfig.projects) {
      if (!request.projectSlugs.includes(project.slug)) continue
      const path = resolveProjectPath({ project, projectsRoot: request.cloneRoot ?? null, orcaRepos,
        localState: host.localState, platform, homeDir })
      if (!path.ok) continue
      targets.set(project.slug, path.value.path)
      const info = await inspectCheckout(r.runner, path.value.path, options)
      existingFolders[path.value.path] = {
        exists: info.kind !== 'absent', isEmpty: false, isGitRepo: info.kind === 'checkout',
        remoteUrl: info.kind === 'checkout' ? info.originUrl : null
      }
    }
    for (const bot of remoteConfig.bots) {
      const { slug, source } = bot.binding
      if (!request.botSlugs.includes(slug)) continue
      await workspace(slug, source)
      const local = matchBot(bot, orcaBots, r, workspaceSources[slug]?.blueprint?.manifest.name)
      if (local) {
        botIds.set(slug, local.id)
        localBotTools[local.id] = await cli.listBotToolNames(local.name)
      }
    }
  }
  for (const [slug, id] of botIds) {
    localBotFiles[id] = await r.files.read(id)
    // Never persist adopted bases during prepare/preview before collision and availability checks pass.
    await r.readBase(slug, id, localBotFiles[id], workspaceSources[slug]?.blueprint, false)
  }
  const availableAgents =
    request.kind === 'restore' || request.kind === 'import-blueprint'
      ? await (cli.listAvailableAgents?.() ?? Promise.resolve(null))
      : null
  const folder = standalone ? null : await backupFolder(r, repoStatus, orcaRepos, [...targets.values()])
  // A folder outside the approved actions cannot invalidate private sync or gain a write.
  // Keep the current inspection for the job note, but compare the rest of the plan as approved.
  const skip = approvedFolder && folder?.path === approvedFolder.snapshot.path &&
    (!approvedFolder.update || unsafe(folder))
  const importBaseProvenance = r.importSource && r.baseBotFiles[r.importSource.botSlug] ? r.importSource : null
  const input = { projectBlueprint, importBaseProvenance, availableAgents,
    ...(knownBotOwners !== null ? { knownBotOwners } : {}),
    backupFolder: skip ? approvedFolder.snapshot : folder,
    request, settings, platform, homeDir, repoStatus, remoteConfig, privateManifestMissing, orcaRepos, orcaBots,
    missingSupport: current?.missingSupport ?? [],
    localBotFiles, localBotTools, workspaceSources, existingWorkspaceSources, existingFolders,
    ...host, baseBotFiles: r.baseBotFiles }
  const { plan, effects } = await createPlan(input)
  for (const { slug, targetPath, repoUrl } of effects.projectClones) {
    const protectedPaths = [r.appDataDir,
      ...orcaRepos.filter(repo => !repo.remoteUrl || !remotesEqual(repo.remoteUrl, repoUrl)).map(repo => repo.path),
      ...host.localState.projects.filter(row => row.slug !== slug).map(row => row.path)]
    if (folder) protectedPaths.push(folder.path)
    if (protectedPaths.some(path => findPathCollisions([
      { key: 'target', path: targetPath }, { key: 'protected', path }
    ], platform, homeDir).length)) {
      plan.conflicts.push({ path: targetPath, message: 'Choose a clone folder outside other projects, backups and Menagerie data.' })
    }
  }
  if (skip) effects.backupFolderUpdate = null
  if (confirm) plan.warnings.unshift(`By applying this plan you confirm that ${url} is private. Verify its access settings first.`)

  function scan(files: RepoFile[], target: AllowlistTarget, extra: SecretFinding[]) {
    const entries = files.map(({ path }) => ({ path, type: 'file' as const }))
    plan.conflicts.push(...allowedPaths(entries, target).issues)
    for (const issue of [...scanRepoFiles(files), ...extra]) {
      plan.conflicts.push({ path: issue.path, message: 'secret_detected ' + issue.message +
        (issue.line ? ' Line ' + issue.line : '') })
    }
  }
  const config = effects.nextPrivateConfig
  if (config) scan(privateFiles(config), { kind: 'private-repo' }, scanPrivateAddresses(config))
  for (const { publication: pub, blueprint } of effects.workspaceBlueprints) {
    scan([PROJECT_MANIFEST, ...blueprintFiles(pub.path, blueprint)], { kind: 'workspace-blueprint', botSlug: pub.botSlug },
      scanBlueprintTools(pub.path, blueprint))
  }
  return { plan, effects, folder, digest: await planDigest(plan), input, targets, botIds, confirm, url }
}

export type Prepared = Awaited<ReturnType<typeof prepare>>
