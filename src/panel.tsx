import {
  atom, Button, Heading, plugin, read, Row, set, settings, Spinner, Stack, Tab, Tabs, Text,
  type PanelContext
} from 'orca'
import { parsePlanRequest, parseRepoUrl, type JobRecord, type MenagerieSettings, type PlanAction, type PlanRequest,
  type RepoVisibilityResult } from './core/model.ts'
import type { DoctorReport, ProjectBlueprintSummary, Reply, StatusSnapshot } from './protocol.ts'
import { Paged, Problem, resetPages } from './ui/common.tsx'
import { confirmed, discard, preview, Review } from './ui/review.tsx'
import { cloneRoot, needsDestination, publishRequest, selection, Selection, ShareBot } from './ui/selection.tsx'
import { BackupFolder, Blueprints, Checklist, Connection, Drift, Job, PrivateBackupNotice, SettingsForm, SetupReport } from './ui/status.tsx'

// Orca remembers the open tab by its value, so values stay the same when labels change.
const tabs = [
  { value: 'sync', label: 'Sync' }, { value: 'save', label: 'Save' },
  { value: 'restore', label: 'Restore' }, { value: 'checklist', label: 'Checklist' },
  { value: 'doctor', label: 'Check setup' }, { value: 'settings', label: 'Settings' }
]
const view = atom('view', 'sync', { persist: 'plugin' })
const status = atom<StatusSnapshot | null>(null)
const visibility = atom<RepoVisibilityResult | null>(null)
const target = atom<string | null>(null)
const job = atom<JobRecord | null>(null)
const report = atom<DoctorReport | null>(null)
const steps = atom<PlanAction[]>([])
const edits = atom<Partial<MenagerieSettings>>({})
const saved = atom(false)
const notice = atom(false)
const cancelling = atom<string | null>(null)
const busy = atom(false)
const error = atom<string | null>(null)

function navigate(next: string) {
  discard()
  resetPages()
  set(error, null)
  set(saved, false)
  if (next !== 'restore') set(cloneRoot, '')
  set(view, next)
}

async function run(action: () => Promise<void>) {
  if (read(busy)) return
  set(busy, true)
  set(error, null)
  try {
    await action()
  } catch {
    set(error, 'Menagerie could not reach its background service. Check Status or reopen the panel.')
  } finally {
    set(busy, false)
  }
}

function result<T>(reply: Reply<T>) {
  if (reply.ok) return reply.value
  set(error, reply.error.code === 'plan_stale'
    ? 'Things changed since your preview. Preview again before applying.' : reply.error.message)
  return null
}

async function cancel(jobId: string) {
  set(cancelling, jobId)
  try {
    const next = result(await plugin.request('job.cancel', { jobId }))
    if (next && read(job)?.id === jobId && read(job)?.status === 'running') {
      set(job, next)
      if (next.status === 'running') return
    }
  } catch {
    set(error, 'Could not cancel the job. Check status and try again.')
  }
  set(cancelling, null)
}

async function verify(repoUrl: string) {
  set(target, repoUrl)
  set(visibility, null)
  try {
    const reply = await plugin.request('repo.checkVisibility', { repoUrl })
    if (read(target) === repoUrl) set(visibility, result(reply))
  } catch {
    if (read(target) === repoUrl) set(error, 'Could not check repository privacy. Try Check Status again.')
  }
}

function receive(next: StatusSnapshot) {
  const previous = read(status)?.repo
  if (previous?.url !== next.repo?.url) {
    discard()
    if (next.repo?.url !== read(target)) {
      set(visibility, null)
      set(target, null)
    }
    set(steps, [])
  } else if (read(preview) && previous?.headCommit !== next.repo?.headCommit) {
    discard()
    set(error, 'The repository changed. Please preview again.')
  }
  set(status, next)
  set(job, next.job)
  if (next.repo && next.repo.url !== read(target)) return verify(next.repo.url)
}

async function refresh() {
  set(visibility, null)
  set(target, null)
  const next = result(await plugin.request('status.get'))
  if (!next) return
  set(notice, false)
  await receive(next)
  if (!next.repo) {
    const url = parseRepoUrl(next.settings.privateRepoUrl)
    if (url.ok && !read(status)?.repo) await verify(url.value)
  }
}

async function saveSettings(fields: MenagerieSettings) {
  if (read(job)?.status === 'running') return
  const value = result(await plugin.request('settings.save', {
    privateRepoUrl: fields.privateRepoUrl?.trim() || null,
    backupParentDir: fields.backupParentDir?.trim() || null,
    orcaCliPath: fields.orcaCliPath?.trim() || null
  }))
  if (!value) return
  set(edits, {})
  set(saved, true)
  set(report, null)
  set(status, { ...read(status)!, settings: value })
  await refresh()
}

async function diagnose() {
  if (read(view) !== 'doctor') navigate('doctor')
  set(report, result(await plugin.request('doctor.run')))
}

/** Importing or publishing a standalone bot blueprint reads only the project's repository, so it needs no private one. */
function allowed(kind: PlanRequest['kind']) {
  if (read(job)?.status === 'running') return false
  return kind === 'import-blueprint' || kind === 'publish-blueprint' ||
    (read(visibility)?.visibility === 'auth_required' && !read(status)?.settingsIssues.length)
}

async function prepare(request: PlanRequest) {
  if (!allowed(request.kind) || (request.kind === 'save' && needsDestination(read(status)!))) return
  discard()
  const parsed = parsePlanRequest(request)
  if (!parsed.ok) {
    const path = parsed.issues[0].path
    set(error, path.endsWith('.cloneRoot')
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
  const value = result(await plugin.request('plan.create', parsed.value))
  if (!value || !allowed(request.kind)) return
  resetPages()
  set(preview, value)
  if (request.kind === 'restore' || request.kind === 'import-blueprint') {
    set(steps, value.plan.actions.filter(action => action.needsUser))
  }
}

async function apply() {
  const value = read(preview)
  if (!value || !confirmed(value) || !allowed(value.plan.request.kind)) return
  discard()
  const started = result(await plugin.request('job.start', { planDigest: value.digest }))
  if (started) {
    navigate('sync')
    const latest = read(job)
    if (latest?.id !== started.id || (latest.status === 'running' && latest.heartbeatAt < started.heartbeatAt)) {
      set(job, started)
    }
  }
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(
    settings.onDidChange(() => {
      discard()
      set(visibility, null)
      set(target, null)
      set(notice, true)
    }),
    plugin.on('status.changed', receive),
    plugin.on('job.changed', next => set(job, next))
  )
  void run(async () => {
    await refresh()
    if (read(view) === 'doctor') await diagnose()
  })
}

function importBlueprint({ repoUrl, baseRef, botSlug }: ProjectBlueprintSummary) {
  return run(() => prepare({ kind: 'import-blueprint', repoUrl, baseRef, botSlug }))
}

async function publishBlueprint() {
  const request = publishRequest(read(status)!)
  if (request) await prepare(request)
}

function hasItems(request: ReturnType<typeof selection>['request']) {
  return request.kind === 'save' ? request.projects.length + request.bots.length > 0
    : request.projectSlugs.length + request.botSlugs.length > 0
}

export default function Panel() {
  const snapshot = read(status)
  const current = read(view)
  const latest = read(job)
  const value = read(preview)
  const diagnostics = read(report)
  const loading = read(busy)
  const disabled = loading || !allowed('save')
  const standalone = value?.plan.request.kind === 'import-blueprint' || value?.plan.request.kind === 'publish-blueprint'
  const issues = snapshot ? [...snapshot.settingsIssues, ...snapshot.configIssues] : []
  const form = snapshot && (current === 'save' || current === 'restore')
    ? selection(snapshot, current) : null
  const choice = form?.request
  const fields = snapshot && { ...snapshot.settings, ...read(edits) }
  const configured = Boolean(snapshot?.settings.privateRepoUrl)
  return <Stack gap="md">
    <Tabs label="Menagerie" value={current} onChange={navigate}>
      {tabs.map(tab => <Tab key={tab.value} {...tab} disabled={loading}/>)}
    </Tabs>
    {latest && <Job job={latest} cancel={() => cancel(latest.id)} cancelling={read(cancelling) === latest.id}/>}
    {read(notice) && <Text>Settings changed. Open Sync and check status again.</Text>}
    {loading && <Spinner label="Checking…"/>}
    {read(error) && <Problem message={read(error)!}/>}
    {!snapshot && !loading && current !== 'sync' && current !== 'doctor' &&
      <Text>Open Sync and check status to load your projects and bots.</Text>}
    {read(saved) && <Text>Settings saved.</Text>}
    {!value && fields && current === 'settings' &&
      <SettingsForm fields={fields} disabled={loading || latest?.status === 'running'}
        change={patch => {
          set(saved, false)
          set(edits, { ...read(edits), ...patch })
        }} save={() => run(() => saveSettings(fields))}/>}
    {!value && snapshot && current === 'sync' && !configured &&
      <PrivateBackupNotice disabled={loading} openSettings={() => navigate('settings')}/>}
    {snapshot && (value ? !standalone : current === 'sync' && configured) &&
      <Connection status={snapshot} visibility={read(visibility)} target={read(target)}/>}
    <Paged id="issues" items={issues} render={page => page.map((issue, i) => <Problem key={i} {...issue}/>)}/>
    {value ? <Review value={value}
      savedBots={snapshot?.bots.flatMap(bot => bot.slug && bot.orcaId ? [bot.orcaId] : []) ?? []} apply={() => run(apply)}
      busy={loading || !allowed(value.plan.request.kind)}
      back={() => navigate(current)}/> : <Stack>
      {current === 'sync' && <Stack>
        <Row wrap>
          <Button icon="refresh" disabled={loading} onPress={() => run(refresh)}>Check Status</Button>
          <Button icon="wrench" disabled={loading} onPress={() => run(diagnose)}>Check setup</Button>
        </Row>
        {snapshot && configured && !snapshot.repo && <Button disabled={disabled}
          onPress={() => run(() => prepare({ kind: 'connect' }))}>Preview connection</Button>}
        {snapshot?.backupFolder && <BackupFolder folder={snapshot.backupFolder} disabled={disabled}
          update={snapshot.repo ? () => run(() => prepare({ kind: 'connect' })) : null}/>}
        {snapshot?.repo && <Stack>
          <Row wrap>
            <Button icon="upload" disabled={disabled} onPress={() => navigate('save')}>Go to Save</Button>
            <Button icon="download" disabled={disabled} onPress={() => navigate('restore')}>Go to Restore</Button>
          </Row>
          <Drift status={snapshot}/>
        </Stack>}
        {snapshot && <ShareBot status={snapshot} disabled={loading || !allowed('publish-blueprint')}
          preview={() => run(publishBlueprint)}/>}
        {snapshot && snapshot.projectBlueprints.length > 0 && <Blueprints items={snapshot.projectBlueprints}
          disabled={loading || !allowed('import-blueprint')} preview={importBlueprint}/>}
      </Stack>}
      {snapshot && choice && (snapshot.repo && allowed(choice.kind) ? <Stack>
        <Selection status={snapshot} mode={choice.kind} cloning={form.cloning}/>
        <Button disabled={disabled || !hasItems(choice) ||
          (choice.kind === 'restore' && form.cloning && !choice.cloneRoot) ||
          (choice.kind === 'save' && needsDestination(snapshot))} tone="accent"
          onPress={() => run(() => prepare(choice))}>
          {choice.kind === 'save' ? 'Preview Save' : 'Preview Restore'}
        </Button>
      </Stack> : !configured ? <PrivateBackupNotice disabled={loading} openSettings={() => navigate('settings')}/>
        : <Text>Open Sync to check the private connection and wait for any running job to finish.</Text>)}
      {current === 'checklist' && snapshot && <Checklist status={snapshot} steps={read(steps)}/>}
      {current === 'doctor' && <Stack>
        <Heading>Check setup</Heading>
        <Text>See whether Git, Orca and your settings are ready.</Text>
        <Button disabled={loading} onPress={() => run(diagnose)}>Check setup</Button>
        {diagnostics && <SetupReport report={diagnostics}/>}
      </Stack>}
    </Stack>}
  </Stack>
}
