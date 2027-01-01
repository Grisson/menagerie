import type { DoctorCheck, DoctorReport, ItemStatus, StatusSnapshot } from '../protocol.ts'
import type { JobRecord, PrivateConfig } from '../core/model.ts'
import { botFilesDigest } from '../core/plan.ts'
import { remotesEqual } from '../core/remotes.ts'
import { listProjectBlueprints } from '../adapters/git/project-blueprints.ts'
import { backupFolder } from './backup.ts'
import { bareBranch, configuration, matchBot } from './plan.ts'
import { failure, type Runtime } from './runtime.ts'

export async function status(r: Runtime, job: JobRecord | null, refresh: boolean): Promise<StatusSnapshot> {
  const { url, store, settingsIssues, cli, host } = r
  const { localState } = host
  const snapshot: StatusSnapshot = {
    backupFolder: null, projectBlueprints: [],
    repo: null, settingsIssues, job, configIssues: [], projects: [], bots: [],
    lastSyncedAt: localState.lastSyncedAt
  }
  let config: PrivateConfig | null = null
  let info = url ? await store.status() : null
  if (url && info) {
    if (refresh) {
      try {
        await r.privacy(url)
        info = await store.pull(r.options)
      } catch (error) {
        snapshot.configIssues.push({ path: 'repo', message: failure(error).message })
      }
    }
    const { headCommit, ahead, behind, dirty } = info
    snapshot.repo = { url, headCommit, ahead, behind, dirty }
    const result = await configuration(r, headCommit)
    if (result.ok) config = result.value
    else snapshot.configIssues.push(...result.issues)
  }
  let repos, bots
  try {
    repos = await cli.listRepos()
    snapshot.backupFolder = await backupFolder(r, info, repos)
    bots = await cli.listBots()
  } catch (error) {
    snapshot.configIssues.push({ path: 'Orca CLI', message: failure(error).message })
    return snapshot
  }
  const installedBotSlugs = localState.bots.filter(row => bots.some(bot => bot.id === row.orcaBotId))
    .map(row => row.slug)
  const projects = repos.map(repo => {
    const ref = repo.baseRef ?? config?.projects.find(p => repo.remoteUrl && remotesEqual(repo.remoteUrl, p.repoUrl))?.baseRef
    return { ...repo, baseRef: ref ? bareBranch(ref) : null }
  })
  const shared = await listProjectBlueprints({ projects, installedBotSlugs, runner: r.git })
  snapshot.projectBlueprints = shared.map(item => ({ ...item,
    installedLocally: item.installedLocally || bots.some(bot => bot.name.toLowerCase() === item.botName.toLowerCase()) }))
  for (const project of config?.projects ?? []) {
    const id = localState.projects.find(item => item.slug === project.slug)?.orcaRepoId
    const matches = repos.filter(repo => repo.remoteUrl && remotesEqual(repo.remoteUrl, project.repoUrl))
    const repo = repos.find(item => item.id === id) ?? (matches.length === 1 ? matches[0] : null)
    snapshot.projects.push({ slug: project.slug, name: project.name, orcaId: repo?.id ?? null,
      state: !repo ? 'not_installed' : !matches.includes(repo) ? 'conflict'
        : repo.name !== project.name ? 'local_changes' : 'in_sync', detail: null })
  }
  for (const bot of config?.bots ?? []) {
    const { slug, source } = bot.binding
    let blueprint = bot.blueprint
    let detail: string | null = null
    if (source.kind === 'workspace' && refresh && !snapshot.configIssues.length) {
      const project = config?.projects.find(item => item.slug === source.projectSlug)
      if (project) {
        try {
          const result = await store.readWorkspaceBlueprint({ repoUrl: project.repoUrl,
            baseRef: project.baseRef, path: source.path }, r.options)
          if (result.blueprint?.ok) blueprint = result.blueprint.value
          else detail = 'No valid blueprint on the target branch. Check the pull request.'
        } catch (error) { detail = failure(error).message }
      }
    }
    const local = matchBot(bot, bots, r, blueprint?.manifest.name)
    const item: ItemStatus & { source: typeof source } = { slug, source, orcaId: local?.id ?? null,
      name: local?.name ?? blueprint?.manifest.name ?? slug, detail,
      state: local ? 'unknown' : 'not_installed' }
    snapshot.bots.push(item)
    if (!local || !blueprint) continue
    try {
      const files = await r.files.read(local.id)
      if (!files) continue
      if (source.kind === 'workspace') await r.readBase(slug, local.id, files, blueprint)
      const current = await botFilesDigest(files)
      const remote = await botFilesDigest({ soul: blueprint.soul, skills: blueprint.skills, memory: bot.memory })
      const base = localState.bots.find(row => row.slug === slug && row.orcaBotId === local.id)?.syncedDigest
      item.state = current === remote ? (local.agent === blueprint.manifest.agent ? 'in_sync' : 'remote_changes')
        : current === base ? 'remote_changes' : remote === base ? 'local_changes' : base ? 'conflict' : 'unknown'
    } catch (error) { item.detail = failure(error).message }
  }
  for (const [items, locals] of [[snapshot.projects, repos], [snapshot.bots, bots]] as const) {
    for (const local of locals) {
      if (!items.some(item => item.orcaId === local.id)) {
        items.push({ slug: null, orcaId: local.id, name: local.name, state: 'not_saved', detail: null })
      }
    }
  }
  return snapshot
}

export async function doctor(r: Runtime): Promise<DoctorReport> {
  const checks: DoctorCheck[] = []
  async function probe(id: string, label: string, fix: string, run: () => Promise<string>) {
    try { checks.push({ id, label, result: 'ok', detail: await run(), fix: null }) }
    catch (error) { checks.push({ id, label, result: 'error', detail: failure(error).message, fix }) }
  }
  const issue = r.settingsIssues[0]
  checks.push({ id: 'settings', label: 'Settings', result: issue ? 'error' : r.url ? 'ok' : 'warning',
    detail: issue?.message ?? null, fix: r.url ? null : 'Check the private repository URL and paths in Settings.' })
  await probe('orca', 'Orca CLI', 'Check the Orca CLI path and local connection.', () => r.cli.version())
  await probe('git', 'Git', 'Install Git and check PATH.', async () => {
    const result = await r.runner.run({ command: 'git', args: ['--version'], cwd: null, env: {}, timeoutMs: 5000 }, r.options)
    if (result.exitCode) throw new Error()
    return result.stdout.trim()
  })
  if (r.url) {
    const { result, confirmedPrivate } = await r.visibility(r.url)
    checks.push({ id: 'privacy', label: 'Repository privacy', detail: result.detail,
      result: result.visibility !== 'auth_required' ? 'error' : confirmedPrivate ? 'ok' : 'warning',
      fix: confirmedPrivate && result.visibility === 'auth_required' ? null : 'Verify private access before syncing.' })
    await probe('config', 'Private configuration', 'Check the connection and repository contents.', async () => {
      const info = await r.store.status()
      if (!info) return 'Ready to connect.'
      const config = await configuration(r, info.headCommit)
      if (!config.ok) throw new Error()
      return `${config.value.projects.length} projects and ${config.value.bots.length} bots.`
    })
  }
  try {
    const folder = r.url && r.settings.backupParentDir
      ? await backupFolder(r, await r.store.status(), await r.cli.listRepos()) : null
    checks.push({ id: 'backup-folder', label: 'Backup folder',
      result: !folder || folder.state === 'up_to_date' || folder.state === 'not_created' ? 'ok' : 'warning',
      detail: folder?.detail ?? 'Optional backup folder not configured.', fix: null })
  } catch (error) {
    checks.push({ id: 'backup-folder', label: 'Backup folder', result: 'warning',
      detail: failure(error).message, fix: 'Check the Orca connection and backup folder settings.' })
  }
  return { checks, checkedAt: Date.now() }
}
