import {
  atom, Button, Collapsible, Heading, on, plugin, read, set, settings, Spinner, Stack, Tab, Tabs, Text, update,
  type PanelContext
} from 'orca'
import { parsePlanRequest, parseRepoUrl, type JobRecord, type MenagerieSettings, type PlanRequest,
  type RepoVisibilityResult } from './core/model.ts'
import type { CurrentBotResult, DoctorReport, ProjectBlueprintSummary, Reply, StatusSnapshot } from './protocol.ts'
import { Paged, Problem, resetPages } from './ui/common.tsx'
import { clearOverwrite, cloneRoot, needsDestination, overwriteLocal, resetShare, RestoreBot, selection, Selection, SyncBot } from './ui/selection.tsx'
import { BackupFolder, Blueprints, Checklist, Connection, Drift, Job, PrivateBackupNotice, SettingsForm, SetupReport } from './ui/status.tsx'

const tabs = [
  { value: 'sync', label: 'Sync' }, { value: 'restore', label: 'Restore' }, { value: 'settings', label: 'Settings' }
] as const
type TabId = (typeof tabs)[number]['value']
type TabError = string | { stale: string }
type Focus = Extract<CurrentBotResult, { kind: 'bot' }>
const currentBot = atom<CurrentBotResult | null>(null)
let workspaceId: string | null | undefined
let sequence = 0
let context: PanelContext
let wasVisible = false

async function checkBot() {
  const ticket = ++sequence
  const previous = read(currentBot)
  set(currentBot, null)
  set(overwriteLocal, false)
  let next: CurrentBotResult | null = null
  try {
    const reply = await plugin.request('bot.current', { workspaceId: workspaceId ?? null })
    if (reply.ok && (workspaceId === undefined || reply.value.workspaceId === workspaceId ||
        (workspaceId === null && reply.value.kind === 'not_bot'))) next = reply.value
  } catch {
    // A failed lookup is never permission to reuse an earlier bot.
  }
  if (ticket !== sequence) return
  if (workspaceId === undefined && next?.kind === 'bot') workspaceId = next.workspaceId
  if (next?.kind !== 'bot' || (previous?.kind === 'bot' && previous.bot.orcaBotId !== next.bot.orcaBotId)) {
    resetShare()
    clearOverwrite()
  }
  const localBots = read(status)?.localBots
  if (next?.kind === 'bot' && localBots && !localBots.some(bot => bot.orcaBotId === next.bot.orcaBotId)) {
    // A recreated bot can leave its old ID in the saved bindings until status is refreshed.
    await run(async tab => { await refresh(tab) })
    if (ticket !== sequence) return
  }
  set(currentBot, next ?? { kind: 'unavailable', workspaceId: workspaceId ?? null, reason: 'host_unavailable' })
}

const view = atom('view', 'sync', { persist: 'plugin' })
const status = atom<StatusSnapshot | null>(null)
const visibility = atom<RepoVisibilityResult | null>(null)
const target = atom<string | null>(null)
const job = atom<JobRecord | null>(null)
const jobTabs = atom<Record<string, TabId>>({})
const report = atom<DoctorReport | null>(null)
const edits = atom<Partial<MenagerieSettings>>({})
const saved = atom(false)
const notice = atom(false)
const cancelling = atom<string | null>(null)
const busy = atom<TabId | null>(null)
const errors = atom<Partial<Record<TabId, TabError>>>({})

function currentTab(): TabId {
  const value = read(view)
  return value === 'restore' || value === 'settings' ? value : 'sync'
}

function defaultJobTab(kind: JobRecord['kind']): TabId {
  if (kind === 'connect') return 'settings'
  if (kind === 'restore' || kind === 'import-blueprint') return 'restore'
  return 'sync'
}

function setTabError(tab: TabId, value: TabError | null) {
  update(errors, old => {
    if (value === null) {
      if (!(tab in old)) return old
      const next = { ...old }
      delete next[tab]
      return next
    }
    return { ...old, [tab]: value }
  })
}

function navigate(next: string) {
  resetPages()
  set(overwriteLocal, false)
  set(saved, false)
  if (next !== 'restore') set(cloneRoot, '')
  set(view, next)
}

async function run(action: (tab: TabId) => Promise<void>, tab: TabId = currentTab()) {
  if (read(busy)) return
  set(busy, tab)
  setTabError(tab, null)
  try {
    await action(tab)
  } catch {
    setTabError(tab, 'Menagerie could not reach its background service. Refresh or reopen the panel.')
  } finally {
    set(busy, null)
  }
}

function result<T>(reply: Reply<T>, tab: TabId = currentTab()) {
  if (reply.ok) return reply.value
  setTabError(tab, reply.error.message)
  return null
}

async function cancel(jobId: string) {
  const tab = currentTab()
  set(cancelling, jobId)
  try {
    const next = result(await plugin.request('job.cancel', { jobId }), tab)
    if (next && read(job)?.id === jobId && read(job)?.status === 'running') {
      set(job, next)
      if (next.status === 'running') return
    }
  } catch {
    setTabError(tab, 'Could not cancel the job. Refresh and try again.')
  }
  set(cancelling, null)
}

async function verify(repoUrl: string, tab: TabId = currentTab()) {
  set(target, repoUrl)
  set(visibility, null)
  try {
    const reply = await plugin.request('repo.checkVisibility', { repoUrl })
    if (read(target) === repoUrl) set(visibility, result(reply, tab))
  } catch {
    if (read(target) === repoUrl) setTabError(tab, 'Could not check repository privacy. Try Refresh again.')
  }
}

function receive(next: StatusSnapshot, tab: TabId = currentTab()) {
  if (read(status)?.repo?.url !== next.repo?.url && next.repo?.url !== read(target)) {
    set(visibility, null)
    set(target, null)
  }
  set(status, next)
  set(overwriteLocal, false)
  set(job, next.job)
  if (next.repo && next.repo.url !== read(target)) return verify(next.repo.url, tab)
}

async function refresh(tab: TabId = currentTab()): Promise<StatusSnapshot | null> {
  set(visibility, null)
  set(target, null)
  const next = result(await plugin.request('status.get'), tab)
  if (!next) return null
  set(notice, false)
  await receive(next, tab)
  if (!next.repo) {
    const url = parseRepoUrl(next.settings.privateRepoUrl)
    if (url.ok && !read(status)?.repo) await verify(url.value, tab)
  }
  return next
}

async function saveSettings(fields: MenagerieSettings, tab: TabId = currentTab()) {
  if (read(job)?.status === 'running') return
  const value = result(await plugin.request('settings.save', {
    privateRepoUrl: fields.privateRepoUrl?.trim() || null,
    backupParentDir: fields.backupParentDir?.trim() || null,
    orcaCliPath: fields.orcaCliPath?.trim() || null
  }), tab)
  if (!value) return
  resetShare()
  clearOverwrite()
  set(edits, {})
  set(saved, true)
  set(report, null)
  set(status, { ...read(status)!, settings: value })
  const fresh = await refresh(tab)
  const live = read(status)
  const freshFolder = fresh?.backupFolder?.state
  const liveFolder = live?.backupFolder?.state
  const unsafeFolder =
    freshFolder === 'dirty' || freshFolder === 'diverged' || freshFolder === 'conflict' ||
    liveFolder === 'dirty' || liveFolder === 'diverged' || liveFolder === 'conflict'
  const needsConnect = !unsafeFolder &&
    (!fresh?.repo || freshFolder === 'not_created' || freshFolder === 'behind') &&
    (!live?.repo || liveFolder === 'not_created' || liveFolder === 'behind')
  if (
    fresh &&
    live &&
    value.privateRepoUrl &&
    fresh.settings.privateRepoUrl === value.privateRepoUrl &&
    fresh.settings.backupParentDir === value.backupParentDir &&
    live.settings.privateRepoUrl === value.privateRepoUrl &&
    live.settings.backupParentDir === value.backupParentDir &&
    fresh.settingsIssues.length === 0 &&
    live.settingsIssues.length === 0 &&
    read(visibility)?.visibility === 'auth_required' &&
    fresh.job?.status !== 'running' &&
    live.job?.status !== 'running' &&
    read(job)?.status !== 'running' &&
    needsConnect
  ) {
    await start({ kind: 'connect' }, undefined, true, tab)
  }
}

async function diagnose(tab: TabId = currentTab()) {
  set(report, null)
  await refresh(tab)
  set(report, result(await plugin.request('doctor.run'), tab))
}

/** Importing or publishing a standalone bot blueprint reads only the project's repository, so it needs no private one. */
function allowed(kind: PlanRequest['kind']) {
  if (read(job)?.status === 'running') return false
  return kind === 'import-blueprint' || kind === 'publish-blueprint' ||
    (read(visibility)?.visibility === 'auth_required' && !read(status)?.settingsIssues.length &&
      (kind === 'connect' || !read(status)?.configIssues.length))
}

async function start(request: PlanRequest, focus?: Focus, keepSaved = false, tab: TabId = currentTab()) {
  if (!allowed(request.kind) || (focus && read(currentBot) !== focus) ||
      (!focus && request.kind === 'save' && needsDestination(read(status)!))) return
  if (!keepSaved) set(saved, false)
  const parsed = parsePlanRequest(request)
  if (!parsed.ok) {
    const path = parsed.issues[0].path
    setTabError(tab, path.endsWith('.cloneRoot')
      ? 'Enter a full path for cloned projects, such as ~/Code.'
      : request.kind === 'publish-blueprint' && path.endsWith('.baseRef')
      ? 'Enter the name of a branch in the project, such as main.'
      : request.kind === 'import-blueprint' || path.endsWith('.projectRepoUrl')
      ? 'Menagerie cannot use the address or branch of this project. Check the project in Orca.'
      : path.includes('.tools') ? 'Check tool names and addresses or commands. Leave out passwords and tokens.'
      : path.endsWith('.agent')
      ? 'Enter an agent for each bot whose settings you changed.'
      : path.endsWith('.purpose')
      ? 'Keep the purpose on one line and do not start it with a hyphen, or leave it blank.'
      : path.endsWith('.model') || path.endsWith('.effort')
        ? 'Use a model name and effort level without spaces, or leave them blank.'
        : 'Check each short name and the project you chose for sharing. Use unique names with lowercase letters, numbers and single hyphens.')
    return
  }
  const reply = focus ? await plugin.request('job.runForBot', {
    workspaceId: focus.workspaceId, orcaBotId: focus.bot.orcaBotId, request: parsed.value
  }) : await plugin.request('job.run', parsed.value)
  const started = result(reply, tab)
  if (started) {
    update(jobTabs, old => ({ ...old, [started.id]: tab }))
    // The job belongs to the bot it was started for, so show it even if the user has since switched.
    const latest = read(job)
    if (latest?.id !== started.id || (latest.status === 'running' && latest.heartbeatAt < started.heartbeatAt)) {
      set(job, started)
    }
  } else if (!reply.ok && reply.error.code === 'conflict' && focus && focus.workspaceId === workspaceId) {
    setTabError(tab, { stale: reply.error.message })
  }
}

export function setup(ctx: PanelContext) {
  context = ctx
  wasVisible = read(ctx.visible)
  workspaceId = undefined
  const legacy = read(view)
  if (legacy === 'doctor') set(view, 'settings')
  if (legacy === 'save') set(view, 'sync')
  if (legacy === 'checklist') set(view, 'restore')
  ctx.subscriptions.push(
    on('workspace.changed', ({ context }) => {
      const id = context?.workspaceId ?? null
      if (id === workspaceId) return
      workspaceId = id
      resetShare()
      clearOverwrite()
      for (const tab of ['sync', 'restore'] as const) {
        // job.runForBot can report the focus change before Orca delivers this event.
        const problem = read(errors)[tab]
        if (problem) setTabError(tab, typeof problem === 'object' ? problem.stale : null)
      }
      void checkBot()
    }),
    settings.onDidChange(() => {
      set(visibility, null)
      set(target, null)
      set(notice, true)
      set(overwriteLocal, false)
    }),
    plugin.on('status.changed', next => void receive(next)),
    plugin.on('job.changed', next => set(job, next))
  )
  void checkBot()
  void run(legacy === 'doctor' ? diagnose : async tab => { await refresh(tab) })
}

function importBlueprint({ repoUrl, baseRef, botSlug }: ProjectBlueprintSummary) {
  return run(tab => start({ kind: 'import-blueprint', repoUrl, baseRef, botSlug }, undefined, false, tab))
}

function hasItems(request: ReturnType<typeof selection>['request']) {
  return request.kind === 'save' ? request.projects.length + request.bots.length > 0
    : request.projectSlugs.length + request.botSlugs.length > 0
}

export default function Panel() {
  // Orca exposes visibility as a read-only atom. Defer writes until rendering ends.
  const visible = read(context.visible)
  if (visible && !wasVisible) void Promise.resolve().then(checkBot)
  wasVisible = visible
  const focus = read(currentBot)
  const snapshot = read(status)
  const current = currentTab()
  const latest = read(job)
  const jobOwner = latest ? (read(jobTabs)[latest.id] ?? defaultJobTab(latest.kind)) : null
  const diagnostics = read(report)
  const busyTab = read(busy)
  const loading = busyTab !== null
  const problem = read(errors)[current] ?? null
  const disabled = loading || !allowed('save')
  const connectDisabled = loading || !allowed('connect')
  const issues = snapshot ? [...snapshot.settingsIssues, ...snapshot.configIssues] : []
  const form = snapshot && current !== 'sync' ? selection(snapshot, current === 'restore' ? 'restore' : 'save') : null
  const choice = form?.request
  const fields = snapshot && { ...snapshot.settings, ...read(edits) }
  const configured = Boolean(snapshot?.settings.privateRepoUrl)
  const openSettings = () => navigate('settings')
  const attention = issues.length || (snapshot?.backupFolder && snapshot.backupFolder.state !== 'up_to_date') ||
    (configured && !loading && read(visibility)?.visibility !== 'auth_required') ||
    (focus?.kind === 'bot' && snapshot?.bots.some(item => item.orcaId === focus.bot.orcaBotId && item.slug && !item.source))
  const hint = read(notice) ? 'Settings changed' : !configured ? 'Set up private backup' : attention ? 'Setup needs attention' : null
  const focusNotice = !focus ? <Text>Checking bot…</Text> : focus.kind === 'unavailable' ? <Stack>
    <Text>Menagerie could not tell which bot is open.</Text>
    <Button onPress={checkBot}>Try again</Button>
  </Stack> : null
  const selectionForm = snapshot && choice && snapshot.repo && allowed(choice.kind) && <Stack>
    <Selection status={snapshot} mode={choice.kind} cloning={form.cloning}/>
    <Button disabled={disabled || !hasItems(choice) ||
      (choice.kind === 'restore' && (!focus || (form.cloning && !choice.cloneRoot))) ||
      (choice.kind === 'save' && needsDestination(snapshot))} tone="accent"
      onPress={() => run(async tab => {
        if (choice.kind === 'save') clearOverwrite()
        await start(choice, undefined, false, tab)
      })}>
      {choice.kind === 'save' ? 'Save selected' : 'Restore projects'}
    </Button>
  </Stack>
  return <Stack gap="md">
    <Tabs label="Menagerie" value={current} onChange={navigate}>
      {tabs.map(tab => <Tab key={tab.value} {...tab} disabled={loading}/>)}
    </Tabs>
    {latest && jobOwner === current && <Job job={latest} cancel={() => cancel(latest.id)} cancelling={read(cancelling) === latest.id}/>}
    {busyTab === current && <Spinner label="Checking…"/>}
    {problem && <Problem message={typeof problem === 'string' ? problem : problem.stale}/>}
    <Stack>
      {current === 'sync' && <Stack>
        {focusNotice || (focus?.kind === 'not_bot' ? <Stack>
          <Text>Open a bot in Orca to sync it.</Text>
          <Button disabled={loading} onPress={() => navigate('restore')}>Open Restore</Button>
        </Stack> : snapshot && focus?.kind === 'bot' && <SyncBot status={snapshot} bot={focus.bot} disabled={loading || !allowed('publish-blueprint')}
          blocked={disabled} settings={openSettings} start={request => run(tab => start(request, focus, false, tab))}/>)}
        {snapshot && hint && <Button size="sm" variant="ghost" disabled={loading} onPress={openSettings}>
          {hint} · Open Settings
        </Button>}
      </Stack>}
      {current === 'restore' && (snapshot ? <Stack>
        {configured && selectionForm ? <Stack>
          {focusNotice || <RestoreBot status={snapshot} bot={focus?.kind === 'bot' ? focus.bot : null}
            disabled={disabled} start={request => {
              if (focus?.kind === 'bot') return run(tab => start(request, focus, false, tab))
            }}/>}
          {snapshot.projects.some(item => item.slug) && <Collapsible title="Projects">{selectionForm}</Collapsible>}
        </Stack> : !configured ? <PrivateBackupNotice disabled={loading} openSettings={openSettings}/>
          : latest?.status === 'running' && snapshot.repo && !issues.length && read(visibility)?.visibility === 'auth_required'
          ? <Text>Wait for the current job to finish before restoring.</Text>
          : <Button disabled={loading} onPress={openSettings}>Check private backup · Open Settings</Button>}
        {snapshot.projectBlueprints.length > 0 && <Collapsible title="Project bot blueprints">
          <Blueprints items={snapshot.projectBlueprints}
            disabled={loading || !focus || !allowed('import-blueprint')} start={importBlueprint}/>
        </Collapsible>}
        <Checklist status={snapshot} steps={latest?.outcome?.steps ?? []}/>
      </Stack> : !loading && <Text>Refresh to load your projects and bots.</Text>)}
      {(current === 'sync' || current === 'restore') && <Button size="sm" icon="refresh" disabled={loading}
        onPress={() => run(async tab => {
          await Promise.all([checkBot(), refresh(tab)])
        })}>Refresh</Button>}
      {current === 'settings' && <Stack>
        {fields && <SettingsForm fields={fields} disabled={loading || latest?.status === 'running'}
          change={patch => {
            set(saved, false)
            set(edits, { ...read(edits), ...patch })
          }} save={() => run(tab => saveSettings(fields, tab))}/>}
        {read(saved) && <Text>Settings saved.</Text>}
        <Heading>Check setup</Heading>
        <Button icon="wrench" disabled={loading} onPress={() => run(diagnose)}>{diagnostics ? 'Re-check' : 'Check setup'}</Button>
        <Paged id="issues" items={issues} render={page => page.map((issue, i) => <Problem key={i} {...issue}/>)}/>
        {snapshot && (configured ? <Connection status={snapshot} visibility={read(visibility)} target={read(target)}/>
          : <PrivateBackupNotice disabled={loading}/>)}
        {snapshot && configured && !snapshot.repo && <Button disabled={connectDisabled}
          onPress={() => run(tab => start({ kind: 'connect' }, undefined, false, tab))}>Connect</Button>}
        {snapshot?.backupFolder && <BackupFolder folder={snapshot.backupFolder} disabled={connectDisabled}
          update={snapshot.repo ? () => run(tab => start({ kind: 'connect' }, undefined, false, tab)) : null}/>}
        {snapshot?.repo && <Drift status={snapshot}/>}
        {diagnostics && <SetupReport report={diagnostics}/>}
        {selectionForm && <Collapsible title="Advanced save">{selectionForm}</Collapsible>}
      </Stack>}
    </Stack>
  </Stack>
}
