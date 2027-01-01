import {
  atom, Button, Badge, Callout, Card, Checkbox, Code, Heading, Input, Link, Progress, read,
  RelativeTime, Row, Stack, Text, update
} from 'orca'
import { hasCredential, type MenagerieSettings, type JobOutcome, type JobRecord, type RepoVisibilityResult } from '../core/model.ts'
import type { BackupFolderStatus, DoctorReport, ProjectBlueprintSummary, StatusSnapshot } from '../protocol.ts'
import { Conflict, folderLabel, Paged, Problem, safeMessage, short, stateLabel } from './common.tsx'

export function SettingsForm({ fields, disabled, change, save }: {
  fields: MenagerieSettings; disabled: boolean
  change: (patch: Partial<MenagerieSettings>) => void; save: () => void
}) {
  const url = fields.privateRepoUrl ?? ''
  return <Card>
    <Row wrap justify="between">
      <Heading level={3}>Private backups</Heading>
    </Row>
    <Text>Optional. You can share and import bots without a private backup repo.</Text>
    <Input label="Private backup repo URL" value={url} disabled={disabled}
      type={hasCredential(url) || /^\s*https?:\/\/[^/]*@/i.test(url) ? 'password' : 'text'} onChange={privateRepoUrl => change({ privateRepoUrl })}/>
    <Text muted>Leave passwords and tokens out of the URL.</Text>
    <Text muted>Use a private repository. Menagerie blocks ones it can see are public, but cannot always confirm that one is private. Connecting or saving confirms that it is.</Text>
    <Input label="Backup folder location" value={fields.backupParentDir ?? ''} disabled={disabled}
      onChange={backupParentDir => change({ backupParentDir })}/>
    <Text muted>Where to keep a visible copy of your backup repo. Leave blank to use Menagerie's default folder.</Text>
    <Stack gap="xs">
      <Heading level={3}>Advanced (optional)</Heading>
      <Input label="Orca CLI path" value={fields.orcaCliPath ?? ''} disabled={disabled}
        onChange={orcaCliPath => change({ orcaCliPath })}/>
      <Text muted>Leave blank for automatic detection.</Text>
    </Stack>
    <Button disabled={disabled} onPress={save}>Save settings</Button>
    <Text muted>Saving a private repository address confirms it is private and connects or clones it automatically.</Text>
  </Card>
}

export function PrivateBackupNotice({ disabled, openSettings }: {
  disabled: boolean; openSettings?: () => void
}) {
  return <Card>
    <Row wrap justify="between">
      <Heading level={3}>Private backups</Heading>
      <Badge>Not configured</Badge>
    </Row>
    <Text>Set a private backup repo URL in Settings to back up or restore your bots and projects.</Text>
    <Text muted>Optional. You can still share and import bots in projects without a private backup repo.</Text>
    {openSettings && <Button icon="settings" disabled={disabled} onPress={openSettings}>Open Settings</Button>}
  </Card>
}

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
      <Text>Check the private backup repo URL on the Settings tab.</Text>}
    {access === 'public' && <Problem message="Choose a private repository on the Settings tab before syncing."/>}
    {access === 'unknown' && <Text tone="warning">Check your connection and try Check setup again.</Text>}
    {visibility?.detail && <Text muted>{safeMessage(visibility.detail)}</Text>}
  </Card>
}

export function BackupFolder({ folder, disabled, update }: {
  folder: BackupFolderStatus; disabled: boolean
  /** null until a private repository is connected. */
  update: (() => void) | null
}) {
  const { path, state, detail } = folder
  const edited = state === 'dirty' || state === 'diverged'
  return <Card>
    <Row wrap justify="between">
      <Heading level={3}>Backup folder</Heading>
      <Badge tone={state === 'up_to_date' ? 'success' : state === 'conflict' ? 'danger' : 'warning'}>
        {folderLabel[state]}
      </Badge>
    </Row>
    <Text>{short(path)}</Text>
    {detail && <Text muted>{safeMessage(detail)}</Text>}
    {edited && <Callout tone="warning" title="Your edits are left untouched">
      <Text>Menagerie will not change this folder. To add your edits to your backups, run git commit and then git push in it. Save and Restore still work.</Text>
    </Callout>}
    {update && (state === 'not_created' || state === 'behind') && <Stack gap="xs">
      <Button disabled={disabled} onPress={update}>
        {state === 'behind' ? 'Update backup folder' : 'Set up backup folder'}
      </Button>
      <Text muted>Menagerie only makes a new copy here or adds newer backups to it. It never overwrites your edits.</Text>
    </Stack>}
  </Card>
}

export function Blueprints({ items, disabled, start }: {
  items: readonly ProjectBlueprintSummary[]; disabled: boolean
  start: (item: ProjectBlueprintSummary) => void
}) {
  return <Stack>
    <Heading level={3}>Project bot blueprints</Heading>
    <Text>Your projects share these bots.</Text>
    <Paged id="blueprints" items={items} size={4} render={page => page.map(item => {
      const key = JSON.stringify([item.projectPath, item.repoUrl, item.baseRef, item.botSlug])
      return <Card key={key}>
        <Row wrap>
          <Text weight="semibold">{short(item.botName, 200)}</Text>
          {item.installedLocally && <Badge tone="success">On this computer</Badge>}
        </Row>
        <Text>From {short(item.projectName, 200)} · {short(item.baseRef, 200)} · Uses {short(item.botAgent, 200)}</Text>
        <Text muted>{safeMessage(item.repoUrl)}</Text>
        {!!item.tools?.length && <Stack gap="xs">
          <Text>Tools it adds:</Text>
          <Paged id={'tools-' + key} items={item.tools} render={tools => tools.map((tool, i) =>
            <Code key={i} block>{short(tool, 2500)}</Code>)}/>
        </Stack>}
        <Text muted>Adds this bot's instructions, skills and tool commands to this computer. Only import from projects you trust.</Text>
        <Button icon="download" disabled={disabled} onPress={() => start(item)}>Import {short(item.botName, 200)}</Button>
      </Card>
    })}/>
  </Stack>
}

export function Drift({ status }: { status: StatusSnapshot }) {
  const items = [...status.projects, ...status.bots]
  const changed = items.filter(item => item.state !== 'in_sync')
  return <Stack>
    <Heading level={3}>Changes</Heading>
    <Text>{status.projects.length} {status.projects.length === 1 ? 'project' : 'projects'} · {status.bots.length} {status.bots.length === 1 ? 'bot' : 'bots'}</Text>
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
  const { subject = null, problems = [], warnings = [], steps = [], changes = [] } = job.outcome ?? {}
  const blocked = job.status === 'failed' && problems.length > 0
  const label = {
    connect: 'Connection', save: 'Save', restore: 'Restore',
    'import-blueprint': 'Bot blueprint import',
    'publish-blueprint': 'Bot blueprint publish'
  }[job.kind]
  const state = { running: 'in progress', succeeded: 'complete', failed: 'failed',
    cancelled: 'cancelled', interrupted: 'interrupted' }[job.status]
  return <Card title={(subject ? short(subject, 200) + ' · ' : '') + label + ' ' + state}>
    {job.status === 'running' && (p?.total
      ? <Progress label={p.completed + ' of ' + p.total} value={Math.min(1, p.completed / p.total)}/>
      : <Progress label="Working…"/>)}
    {p && !warnings.includes(p.message) && <Text>{safeMessage(p.message)}</Text>}
    {job.status === 'running' && <Button disabled={cancelling} onPress={cancel}>
      {cancelling ? 'Cancelling…' : 'Cancel'}
    </Button>}
    {blocked ? <Stack>
      <Text weight="semibold">Nothing was changed.</Text>
      <Paged id={'problems-' + job.id} items={problems} render={page => page.map((issue, i) =>
        <Conflict key={i} {...issue}/>)}/>
    </Stack> : job.error && <Problem message={job.error.message}/>}
    <Paged id={'changes-' + job.id} items={changes} render={page => page.map((change, i) =>
      <Text key={i}>{safeMessage(change)}</Text>)}/>
    {warnings.length > 0 && <Callout tone="warning" title="Good to know">
      <Paged id={'warnings-' + job.id} items={warnings} render={page => page.map((warning, i) =>
        <Text key={i}>{safeMessage(warning)}</Text>)}/>
    </Callout>}
    {steps.length > 0 && <Callout title="Your turn">
      <Paged id={'steps-' + job.id} items={steps} render={page => page.map((step, i) =>
        <Text key={i}>{safeMessage(step.summary)}</Text>)}/>
    </Callout>}
    <Paged id={'links-' + job.id} items={job.publications} render={page => page.map(pub =>
      pub.prUrl ? <Link key={pub.botSlug} href={pub.prUrl}>Open pull request for {pub.botSlug}</Link>
        : <Text key={pub.botSlug}>Open a pull request from {pub.branch} in your project.</Text>)}/>
  </Card>
}

export function SetupReport({ report }: { report: DoctorReport }) {
  return <Stack>
    <Heading level={3}>System checks</Heading>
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

export function Checklist({ status, steps }: { status: StatusSnapshot; steps: JobOutcome['steps'] }) {
  const missing = status.bots.filter(bot => bot.state === 'not_installed' &&
    !steps.some(step => step.botSlug === bot.slug))
  const tasks = [
    ...steps.map(step => safeMessage(step.summary)),
    ...missing.map(bot => 'Create ' + bot.name + ' in Orca. ' +
      (bot.detail || 'Choose Restore selected to see which agent to use.')),
    'Sign in to each agent on this computer.',
    'Sign in to your connectors.',
    'Connect each bot’s tools in the terminal.'
  ]
  return <Stack>
    <Heading>After restoring or importing</Heading>
    <Text>In Orca, create or accept any missing bots with the names and agents shown. Then restore or import again.</Text>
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
