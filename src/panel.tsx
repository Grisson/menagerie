import {
  atom, Button, Heading, plugin, read, Row, set, settings, Spinner, Stack, Tab, Tabs, Text,
  type PanelContext
} from 'orca'
import { parsePlanRequest, parseRepoUrl, type JobRecord, type PlanAction, type PlanRequest,
  type RepoVisibilityResult } from './core/model.ts'
import type { DoctorReport, Reply, StatusSnapshot } from './protocol.ts'
import { Paged, Problem, resetPages } from './ui/common.tsx'
import { confirmed, discard, preview, Review } from './ui/review.tsx'
import { needsDestination, selection, Selection } from './ui/selection.tsx'
import { Checklist, Connection, Doctor, Drift, Job } from './ui/status.tsx'

const view = atom('view', 'sync', { persist: 'plugin' })
const status = atom<StatusSnapshot | null>(null)
const visibility = atom<RepoVisibilityResult | null>(null)
const target = atom<string | null>(null)
const job = atom<JobRecord | null>(null)
const report = atom<DoctorReport | null>(null)
const steps = atom<PlanAction[]>([])
const notice = atom(false)
const cancelling = atom<string | null>(null)
const busy = atom(false)
const error = atom<string | null>(null)

function navigate(next: string) {
  discard()
  resetPages()
  set(error, null)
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
    const raw = await settings.get('privateRepoUrl')
    const url = parseRepoUrl(typeof raw === 'string' ? raw.trim() : raw)
    if (url.ok && !read(status)?.repo) await verify(url.value)
  }
}

async function diagnose() {
  if (read(view) !== 'doctor') navigate('doctor')
  set(report, result(await plugin.request('doctor.run')))
}

function allowed() {
  return read(job)?.status !== 'running' && read(visibility)?.visibility === 'auth_required' &&
    !read(status)?.settingsIssues.length
}

async function prepare(request: PlanRequest) {
  if (!allowed() || (request.kind === 'save' && needsDestination(read(status)!))) return
  discard()
  const parsed = parsePlanRequest(request)
  if (!parsed.ok) {
    const path = parsed.issues[0].path
    set(error, path.includes('.tools') ? 'Check tool names and addresses or commands. Leave out passwords and tokens.'
      : path.endsWith('.agent') || path.endsWith('.purpose')
      ? 'Enter an agent and purpose for each bot whose settings you changed.'
      : path.endsWith('.model') || path.endsWith('.effort')
        ? 'Use a model name and effort level without spaces, or leave them blank.'
        : 'Check each short name and the project you chose for sharing. Use unique names with lowercase letters, numbers and single hyphens.')
    return
  }
  const value = result(await plugin.request('plan.create', parsed.value))
  if (!value || !allowed()) return
  resetPages()
  set(preview, value)
  if (request.kind === 'restore') {
    set(steps, value.plan.actions.filter(action => action.needsUser))
  }
}

async function apply() {
  const value = read(preview)
  if (!value || !confirmed(value) || !allowed()) return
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

function hasItems(request: PlanRequest) {
  if (request.kind === 'connect') return true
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
  const disabled = loading || !allowed()
  const issues = snapshot ? [...snapshot.settingsIssues, ...snapshot.configIssues] : []
  const choice = snapshot && (current === 'save' || current === 'restore')
    ? selection(snapshot, current) : null
  return <Stack gap="md">
    <Tabs label="Menagerie" value={current} onChange={navigate}>
      {['Sync', 'Save', 'Restore', 'Checklist', 'Doctor'].map(label =>
        <Tab key={label} value={label.toLowerCase()} label={label} disabled={loading}/>)}
    </Tabs>
    {latest && <Job job={latest} cancel={() => cancel(latest.id)} cancelling={read(cancelling) === latest.id}/>}
    {read(notice) && <Text>Settings changed. Open Sync and check status again.</Text>}
    {loading && <Spinner label="Checking…"/>}
    {read(error) && <Problem message={read(error)!}/>}
    {!snapshot && !loading && current !== 'sync' && current !== 'doctor' &&
      <Text>Open Sync and check status to load your projects and bots.</Text>}
    {snapshot && (current === 'sync' || value) && <Connection status={snapshot} visibility={read(visibility)} target={read(target)}/>}
    <Paged id="issues" items={issues} render={page => page.map((issue, i) => <Problem key={i} {...issue}/>)}/>
    {value ? <Review value={value}
      savedBots={snapshot?.bots.flatMap(bot => bot.slug && bot.orcaId ? [bot.orcaId] : []) ?? []} apply={() => run(apply)}
      busy={disabled}
      back={() => navigate(current)}/> : <Stack>
      {current === 'sync' && <Stack>
        <Row wrap>
          <Button icon="refresh" disabled={loading} onPress={() => run(refresh)}>Check Status</Button>
          <Button icon="wrench" disabled={loading} onPress={() => run(diagnose)}>Run Doctor</Button>
        </Row>
        {snapshot && !snapshot.repo && <Button disabled={disabled}
          onPress={() => run(() => prepare({ kind: 'connect' }))}>Preview connection</Button>}
        {snapshot?.repo && <Stack>
          <Row wrap>
            <Button icon="upload" disabled={disabled} onPress={() => navigate('save')}>Go to Save</Button>
            <Button icon="download" disabled={disabled} onPress={() => navigate('restore')}>Go to Restore</Button>
          </Row>
          <Drift status={snapshot}/>
        </Stack>}
      </Stack>}
      {snapshot && choice && choice.kind !== 'connect' && (snapshot.repo && allowed() ? <Stack>
        <Selection status={snapshot} mode={choice.kind}/>
        <Button disabled={disabled || !hasItems(choice) || (choice.kind === 'save' && needsDestination(snapshot))} tone="accent"
          onPress={() => run(() => prepare(choice))}>
          {choice.kind === 'save' ? 'Preview Save' : 'Preview Restore'}
        </Button>
      </Stack> : <Text>Open Sync to check the private connection and wait for any running job to finish.</Text>)}
      {current === 'checklist' && snapshot && <Checklist status={snapshot} steps={read(steps)}/>}
      {current === 'doctor' && <Stack>
        <Heading>Doctor</Heading>
        <Button disabled={loading} onPress={() => run(diagnose)}>Run Doctor</Button>
        {diagnostics && <Doctor report={diagnostics}/>}
      </Stack>}
    </Stack>}
  </Stack>
}
