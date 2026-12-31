import {
  atom, Button, Badge, Callout, Card, Checkbox, Code, Heading, Link, Progress, read,
  RelativeTime, Row, Stack, Text, update
} from 'orca'
import type { JobRecord, PlanAction, RepoVisibilityResult } from '../core/model.ts'
import type { DoctorReport, StatusSnapshot } from '../protocol.ts'
import { Paged, Problem, safeMessage, short, stateLabel } from './common.tsx'

export function Connection({ status, visibility, target }: {
  status: StatusSnapshot; visibility: RepoVisibilityResult | null; target: string | null
}) {
  const { repo, lastSyncedAt } = status
  const access = visibility?.visibility
  return <Card>
    <Row wrap justify="between">
      <Heading level={3}>{repo ? 'Connected' : 'Set up sync'}</Heading>
      {!target && !repo ? <Badge>Not connected</Badge> : access === 'public' ? <Badge tone="danger">Public · blocked</Badge>
        : access === 'auth_required' ? <Badge tone="success">Private or missing</Badge>
        : <Badge tone="warning">Privacy unknown</Badge>}
    </Row>
    {repo ? <Stack gap="xs">
      <Text>{short(repo.url, 2048)}</Text>
      <Text>{repo.ahead} to upload · {repo.behind} to download</Text>
      {repo.dirty && <Text tone="warning">There are unsaved changes in the repository folder.</Text>}
      {lastSyncedAt === null ? <Text muted>Never synced</Text>
        : <Text muted>Last synced <RelativeTime at={lastSyncedAt}/></Text>}
    </Stack> : target ? <Text>{target}</Text> :
      <Text>In Menagerie settings, enter your Private repository URL and Projects folder. Leave passwords and tokens out of the URL. Then check status.</Text>}
    {access === 'public' && <Problem message="Choose a private repository in Menagerie settings before syncing."/>}
    {access === 'unknown' && <Text tone="warning">Check your connection and try Check Status again.</Text>}
    {visibility?.detail && <Text muted>{safeMessage(visibility.detail)}</Text>}
  </Card>
}

export function Drift({ status }: { status: StatusSnapshot }) {
  const items = [...status.projects, ...status.bots]
  const changed = items.filter(item => item.state !== 'in_sync')
  return <Stack>
    <Heading level={3}>{status.projects.length} {status.projects.length === 1 ? 'project' : 'projects'} · {status.bots.length} {status.bots.length === 1 ? 'bot' : 'bots'}</Heading>
    <Text>{!items.length ? 'No projects or bots found.' : changed.length
      ? changed.length + ' need attention' : 'Everything is up to date.'}</Text>
    <Paged id="drift" items={changed} render={page => page.map((item, i) =>
      <Stack key={i} gap="xs">
        <Row wrap><Text>{short(item.name)}</Text>
          <Badge tone={item.state === 'conflict' ? 'danger' : 'warning'}>{stateLabel[item.state]}</Badge>
        </Row>
        {item.detail && <Text muted>{short(item.detail)}</Text>}
      </Stack>)}/>
  </Stack>
}

export function Job({ job, cancel, cancelling }: { job: JobRecord; cancel: () => void; cancelling: boolean }) {
  const p = job.progress
  const label = {
    connect: 'Connection', save: 'Save', restore: 'Restore', 'import-blueprint': 'Import bot blueprint'
  }[job.kind]
  const state = { running: 'in progress', succeeded: 'complete', failed: 'failed',
    cancelled: 'cancelled', interrupted: 'interrupted' }[job.status]
  return <Card title={label + ' ' + state}>
    {job.status === 'running' && (p?.total
      ? <Progress label={p.completed + ' of ' + p.total} value={Math.min(1, p.completed / p.total)}/>
      : <Progress label="Working…"/>)}
    {p && <Text>{safeMessage(p.message)}</Text>}
    {job.status === 'running' && <Button disabled={cancelling} onPress={cancel}>
      {cancelling ? 'Cancelling…' : 'Cancel'}
    </Button>}
    {job.error && <Problem message={job.error.message}/>}
    <Paged id="links" items={job.publications} render={page => page.map(pub =>
      pub.prUrl ? <Link key={pub.botSlug} href={pub.prUrl}>Open pull request for {pub.botSlug}</Link>
        : <Text key={pub.botSlug}>Open a pull request from {pub.branch} in your project.</Text>)}/>
  </Card>
}

export function Doctor({ report }: { report: DoctorReport }) {
  return <Stack>
    <Text>Checked <RelativeTime at={report.checkedAt}/></Text>
    {!report.checks.length && <Text>No checks were reported.</Text>}
    <Paged id="checks" items={report.checks} render={page => page.map(check =>
      <Card key={check.id}>
        <Row wrap>
          <Text weight="semibold">{short(check.label)}</Text>
          <Badge tone={check.result === 'ok' ? 'success' : check.result === 'error' ? 'danger' : 'warning'}>
            {{ ok: 'Ready', warning: 'Check this', error: 'Needs a fix', unknown: 'Not checked' }[check.result]}
          </Badge>
        </Row>
        {check.detail && <Text muted>{short(check.detail)}</Text>}
        {check.fix && <Text>{short(check.fix)}</Text>}
      </Card>)}/>
  </Stack>
}

const completed = atom<Record<string, boolean>>('checklist', {}, { persist: 'plugin' })

export function Checklist({ status, steps }: { status: StatusSnapshot; steps: PlanAction[] }) {
  const missing = status.bots.filter(bot => bot.state === 'not_installed' &&
    !steps.some(step => step.botSlug === bot.slug))
  const tasks = [
    ...steps.map(step => step.summary),
    ...missing.map(bot => 'Create ' + bot.name + ' in Orca. ' +
      (bot.detail || 'Preview Restore to check which agent to use.')),
    'Sign in to each agent on this computer.',
    'Sign in to your connectors.',
    'Connect each bot’s tools in the terminal.'
  ]
  return <Stack>
    <Heading>After restoring</Heading>
    <Text>In Orca, create or accept any missing bots with the names and agents shown. Then preview again.</Text>
    <Paged id="tasks" items={tasks} render={(page, offset) => page.map((task, i) => {
      const key = short(task, 200)
      return <Stack key={offset + i}>
        <Checkbox label={key} checked={read(completed)[key] === true}
          onChange={value => update(completed, old => ({ ...old, [key]: value }))}/>
        {task.length > 200 && <Text>{short(task)}</Text>}
        {offset + i === tasks.length - 1 && <Code block>orca bot tools connect --help</Code>}
      </Stack>
    })}/>
  </Stack>
}
