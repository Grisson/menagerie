import { atom, Button, Callout, Checkbox, Code, Heading, read, set, Stack, Table, Text } from 'orca'
import type { Plan, PlanAction } from '../core/model.ts'
import { Conflict, location, Paged, safeMessage, short } from './common.tsx'

export type Preview = { plan: Plan; digest: string }
export const preview = atom<Preview | null>(null)
const approved = atom<string | null>(null)
const trusted = atom<string | null>(null)

export function discard() {
  set(preview, null)
  set(approved, null)
  set(trusted, null)
}

function sensitive(action: PlanAction) {
  return ['add-bot-tool', 'configure-bot', 'write-bot-files', 'publish-workspace-blueprint'].includes(action.kind)
    || /SOUL\.md|\bskills?\b|\bMCP\b/i.test(action.summary)
    || action.paths.some(path => /(^|[\\/])(SOUL\.md|skills|bot\.json)([\\/]|$)/i.test(path))
}

export function confirmed({ plan, digest }: Preview) {
  return !plan.conflicts.length && read(approved) === digest &&
    (!plan.actions.some(sensitive) || read(trusted) === digest)
}

function actionName(action: PlanAction) {
  if (action.needsUser) return 'Your turn'
  if (/^skip\b/i.test(action.summary)) return 'Skip'
  if (/^create\b/i.test(action.summary)) return 'Create'
  return {
    'connect-repo': 'Connect', 'write-config': 'Update', 'publish-workspace-blueprint': 'Publish',
    'commit-and-push': 'Upload', 'clone-project': 'Create', 'register-project': 'Add',
    'offer-bot': 'Create', 'configure-bot': 'Update', 'write-bot-files': 'Update',
    'update-backup-folder': 'Update backup folder',
    'add-bot-tool': 'Add tool'
  }[action.kind]
}

export function Review({ value, busy, apply, back, savedBots }: {
  value: Preview; savedBots: string[]; busy: boolean; apply: () => void; back: () => void
}) {
  const { plan, digest } = value
  const rows = [
    ...plan.conflicts.map(issue => ({ action: 'Conflict', detail: location(issue.path) })),
    ...plan.actions.flatMap(action => [
      { action: actionName(action), detail: action.summary },
      ...action.paths.map(detail => ({ action: 'Path', detail }))
    ])
  ]
  return <Stack>
    <Heading>Review changes</Heading>
    <Text>Nothing has changed yet. Check every page before you approve.</Text>
    {plan.baseCommit && <Text muted>Based on {plan.baseCommit}</Text>}
    {plan.request.kind === 'save' && plan.request.bots.some(bot => bot.manifest && savedBots.includes(bot.orcaBotId)) &&
      <Callout tone="warning" title="Bot settings will be replaced">
        <Text>For existing bots you edited, only the settings and tools you entered will be saved.</Text>
      </Callout>}
    {plan.conflicts.length > 0 && <Callout tone="danger" title="Changes blocked">
      <Text>Resolve these problems and preview again.</Text>
      <Paged id="conflicts" items={plan.conflicts} render={page => page.map((issue, i) =>
        <Conflict key={i} {...issue}/>)}/>
    </Callout>}
    <Paged id="warnings" items={plan.warnings} render={page => page.map((warning, i) =>
      <Callout key={i} tone="warning"><Text>{safeMessage(warning)}</Text></Callout>)}/>
    <Paged id="publish" items={plan.workspacePublications} size={2} render={page => page.map(pub =>
      <Callout key={pub.botSlug} tone="warning" title="This project may be public">
        <Text>Anyone with access can read the blueprint for {pub.botSlug}.</Text>
        <Code block>{pub.repoUrl}</Code>
        <Text>{pub.path}</Text>
        <Text>From {pub.branch} into {pub.baseRef}</Text>
        <Text>Starting revision</Text>
        <Code block>{pub.workspaceBaseRevision}</Code>
      </Callout>)}/>
    <Paged id="actions" items={rows} size={10} render={(page, offset) => <Stack>
      <Table label="Planned changes" emptyText="Nothing to change"
        columns={[{ key: 'action', label: 'Action', width: 'xs' }, { key: 'detail', label: 'Details' }]}
        rows={page.map((row, i) => ({ key: String(offset + i),
          cells: { action: row.action, detail: short(row.detail, 220) } }))}/>
      {page.map((row, i) => row.detail.length > 45 && <Text key={i}>{short(row.detail, 2500)}</Text>)}
    </Stack>}/>
    {!plan.conflicts.length && rows.length > 0 && <Stack>
      {plan.actions.some(sensitive) && <Checkbox label="I trust these bot instructions, skills and tool commands"
        description="They can change how bots act and run programs on this computer."
        checked={read(trusted) === digest} onChange={yes => set(trusted, yes ? digest : null)}/>}
      <Checkbox label="I approve these changes" checked={read(approved) === digest}
        onChange={yes => set(approved, yes ? digest : null)}/>
      <Button tone="accent" disabled={busy || !confirmed(value)} onPress={apply}>Apply changes</Button>
    </Stack>}
    <Button disabled={busy} variant="outline" onPress={back}>Back</Button>
  </Stack>
}
