import { atom, Button, Card, Checkbox, Collapsible, Row, Heading, Input, read, Select, set, Stack, Switch, Text, update } from 'orca'
import { hasCredential, parseBinding, parseRepoUrl, parseSlug, repoPaths, type BotTool, type BotManifest, type BotManifestDraft, type PlanRequest } from '../core/model.ts'
import type { ItemStatus, LocalBotSummary, StatusSnapshot } from '../protocol.ts'
import { Paged, short, stateLabel } from './common.tsx'

const overwriteWarning =
  "Replaces this bot's instructions, skills, and memory in your private backup with this computer's copy. Other bots in the backup are untouched."

type Mode = 'save' | 'restore'
type Draft = {
  selected: boolean
  slug: string
  edit: boolean
  publish: boolean | null
  overwrite: boolean
  tools: BotTool[]
  project: string
  agent: string
  purpose: string
  model: string
  effort: string
  codeWork: BotManifest['codeWork']
  questions: BotManifest['questions']
}

const drafts = atom<Record<string, Draft>>({})

export function choices(status: StatusSnapshot, mode: Mode) {
  function group(items: ItemStatus[], bot: boolean) {
    return items.filter(item => mode === 'save' ? item.orcaId : item.slug).map(item => {
      // Require a deliberate choice if a saved binding cannot be verified.
      const binding = bot && item.slug && 'source' in item
        ? parseBinding({ schemaVersion: 1, slug: item.slug, source: item.source }) : null
      const source = binding?.ok ? binding.value.source : null
      const key = JSON.stringify([status.repo?.url, mode, bot, item.orcaId, item.slug, source])
      const draft: Draft = read(drafts)[key] ?? {
        selected: mode === 'restore',
        slug: item.slug ?? item.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
        edit: !item.slug, tools: [],
        publish: source ? source.kind === 'workspace' : item.slug && bot ? null : false,
        overwrite: false,
        project: source?.kind === 'workspace' ? source.projectSlug : '', agent: '', purpose: '',
        model: '', effort: '', codeWork: null, questions: null
      }
      function change(patch: Partial<Draft>) {
        update(drafts, old => ({ ...old, [key]: { ...(old[key] ?? draft), ...patch } }))
      }
      return { item, bot, key, draft, change }
    })
  }
  const projects = group(status.projects, false)
  return mode === 'restore' ? projects : [...projects, ...group(status.bots, true)]
}

export function needsDestination(status: StatusSnapshot) {
  return choices(status, 'save').some(({ draft }) => draft.selected && draft.publish === null)
}

export function clearOverwrite() {
  update(drafts, old => {
    let changed = false
    const next: Record<string, Draft> = {}
    for (const [key, draft] of Object.entries(old)) {
      if (draft.overwrite) {
        changed = true
        next[key] = { ...draft, overwrite: false }
      } else {
        next[key] = draft
      }
    }
    return changed ? next : old
  })
}

export const cloneRoot = atom('')

export function selection(status: StatusSnapshot, mode: Mode): {
  request: Extract<PlanRequest, { kind: Mode }>
  cloning: boolean
} {
  const selected = choices(status, mode).filter(row => row.draft.selected)
  const bots = selected.filter(row => row.bot)
  const projects = selected.filter(row => !row.bot)
  if (mode === 'restore') {
    const cloning = projects.some(row => !row.item.orcaId)
    return { cloning, request: {
      kind: mode,
      projectSlugs: projects.map(row => row.draft.slug),
      botSlugs: [],
      cloneRoot: cloning ? read(cloneRoot).trim() || null : null
    } }
  }
  const request: Extract<PlanRequest, { kind: 'save' }> = {
    kind: mode,
    projects: projects.map(({ item, draft }) => ({ orcaRepoId: item.orcaId!, slug: draft.slug })),
    bots: bots.map(({ item, draft }) => ({
      orcaBotId: item.orcaId!,
      slug: draft.slug,
      source: draft.publish ? {
        kind: 'workspace', projectSlug: draft.project, path: repoPaths.workspaceBlueprint(draft.slug)
      } : { kind: 'private' },
      manifest: draft.edit ? {
        schemaVersion: 1, name: item.name, slug: draft.slug,
        agent: draft.agent.trim(), purpose: draft.purpose.trim() || null,
        model: draft.model.trim() || null, effort: draft.effort.trim() || null,
        codeWork: draft.codeWork, questions: draft.questions, tools: draft.tools
      } : null,
      ...(!draft.publish && draft.overwrite ? { overwrite: true } : {})
    }))
  }
  return { request, cloning: false }
}

function BotFields({ draft, change, item }: ReturnType<typeof choices>[number]) {
  const tools = draft.tools
  function replace(index: number, tool: BotTool) {
    change({ tools: tools.map((old, i) => i === index ? tool : old) })
  }
  return <Stack>
    <Text>Only the agent is required. Other blank choices use Orca defaults.</Text>
    {item.slug !== null && <Text tone="warning">This replaces all saved settings and tools. Add each tool you want to keep.</Text>}
    <Input label="Agent" placeholder="codex" maxLength={200} value={draft.agent} onChange={agent => change({ agent })}/>
    <Input label="Purpose (optional)" maxLength={2000} value={draft.purpose} onChange={purpose => change({ purpose })}/>
    <Text muted>What this bot is for. Leave it blank and Menagerie fills it in from SOUL.md, or from the bot’s name.</Text>
    <Input label="Model" maxLength={200} value={draft.model} onChange={model => change({ model })}/>
    <Input label="Effort" maxLength={200} value={draft.effort} onChange={effort => change({ effort })}/>
    <Select label="Who writes code?" value={draft.codeWork ?? 'default'} options={[
      { value: 'default', label: 'Orca default' }, { value: 'self', label: 'This bot' },
      { value: 'workers', label: 'Workers' }
    ]} onChange={v => change({ codeWork: v === 'self' || v === 'workers' ? v : null })}/>
    <Select label="Where should questions go?" value={draft.questions ?? 'default'} options={[
      { value: 'default', label: 'Orca default' }, { value: 'chat', label: 'Chat' },
      { value: 'needs-you', label: 'Needs You' }
    ]} onChange={v => change({ questions: v === 'chat' || v === 'needs-you' ? v : null })}/>
    <Text>Tools are optional. Leave out passwords and tokens.</Text>
    <Paged id={'tools-' + item.orcaId} items={tools} size={2} render={(page, offset) => page.map((tool, i) => {
      const index = offset + i
      const value = tool.kind === 'url' ? tool.url : tool.command
      return <Stack key={index}>
        <Input label="Tool name" maxLength={200} value={tool.name}
          onChange={name => replace(index, { ...tool, name })}/>
        <Input label={tool.kind === 'url' ? 'Tool URL' : 'Tool command'} maxLength={2048}
          value={value} type={hasCredential(value) ? 'password' : 'text'} invalid={hasCredential(value)}
          onChange={text => replace(index, tool.kind === 'url' ? { ...tool, url: text } : { ...tool, command: text })}/>
        <Button onPress={() => change({ tools: tools.filter((_, j) => j !== index) })}>Remove tool</Button>
      </Stack>
    })}/>
    <Button onPress={() => change({ tools: [...tools, { kind: 'url', name: '', url: '' }] })}>Add URL tool</Button>
    <Button onPress={() => change({ tools: [...tools, { kind: 'command', name: '', command: '' }] })}>Add command tool</Button>
  </Stack>
}

export function Selection({ status, mode, cloning }: { status: StatusSnapshot; mode: Mode; cloning: boolean }) {
  const rows = choices(status, mode)
  const save = mode === 'save'
  return <Stack>
    <Heading>{save ? 'Save to your private repository' : 'Restore projects on this computer'}</Heading>
    <Text>{save ? 'Choose projects and bots. Give each new item a short name with lowercase letters, numbers and hyphens.'
      : 'Choose projects to restore.'}</Text>
    <Text>{rows.filter(row => row.draft.selected).length} of {rows.length} selected</Text>
    <Paged id={mode} items={rows} size={4} render={page => page.map(row => {
      const { item, key, draft, bot, change } = row
      const label = bot ? 'Bot' : !save && !item.orcaId ? 'Clone project' : 'Project'
      return <Card key={key}>
        <Checkbox label={label + ' · ' + short(item.name, 200)} description={stateLabel[item.state]}
          checked={draft.selected} onChange={selected => change({ selected, ...(selected ? {} : { overwrite: false }) })}/>
        {item.slug && <Text muted>{item.slug}</Text>}
        {save && draft.selected && <Stack>
          {!item.slug && <Input label="Short name" maxLength={64} value={draft.slug}
            onChange={slug => change({ slug, overwrite: false })}/>}
          {bot && <Stack>
            {item.slug && <Switch label="Replace saved settings" checked={draft.edit}
              onChange={edit => change({ edit })}/>}
            {draft.edit && <BotFields {...row}/>}
            <Switch label="Publish a bot blueprint" checked={draft.publish === true}
              onChange={publish => change({ publish, ...(publish ? { overwrite: false } : {}) })}/>
            {draft.publish === null ? <Stack>
              <Text>Orca did not report where this blueprint lives. Choose its current destination to keep it there.</Text>
              <Button onPress={() => change({ publish: false })}>Use private repository</Button>
            </Stack> : draft.publish ? <Stack>
              <Text>Share instructions, settings and skills with the project. Anyone who can see it can read them. Memory stays private.</Text>
              <Input label="Project short name" maxLength={64} value={draft.project}
                onChange={project => change({ project })}/>
            </Stack> : <Stack>
              <Text muted>The blueprint will live in your private repository.</Text>
              <Switch label="Overwrite backup copy" checked={draft.overwrite}
                onChange={overwrite => change({ overwrite })}/>
              {draft.overwrite && <Text tone="warning">{overwriteWarning}</Text>}
            </Stack>}
          </Stack>}
        </Stack>}
      </Card>
    })}/>
    {cloning && <Stack gap="xs">
      <Input label="Folder for cloned projects" placeholder="~/Code" value={read(cloneRoot)}
        onChange={value => set(cloneRoot, value)}/>
      <Text muted>Where to create local copies of missing projects on this computer.</Text>
    </Stack>}
  </Stack>
}

type Share = {
  projectId: string
  slug: string | null
  baseRef: string | null
  purpose: string
  replace: boolean
  overwrite: boolean
}
const initial: Share = { projectId: '', slug: null, baseRef: null, purpose: '', replace: false, overwrite: false }
const share = atom(initial)

export function resetShare() {
  set(share, initial)
}

export const overwriteLocal = atom(false)

function backupMatch(status: StatusSnapshot, bot: LocalBotSummary) {
  const saved = status.bots.filter(item => item.slug !== null)
  const bound = saved.filter(item => item.orcaId === bot.orcaBotId)
  const matches = bound.length ? bound : saved.filter(item => item.name.toLowerCase() === bot.name.toLowerCase())
  const match = matches.length === 1 ? matches[0] : null
  return {
    slug: match && (!match.orcaId || match.orcaId === bot.orcaBotId) ? match.slug : null,
    ambiguous: matches.length > 1
  }
}

function restoreRequest(slug: string, overwrite = false): PlanRequest {
  return { kind: 'restore', projectSlugs: [], botSlugs: [slug], cloneRoot: null,
    ...(overwrite ? { overwrite: true } : {}) }
}

export function RestoreBot({ status, bot, disabled, start }: {
  status: StatusSnapshot; bot: LocalBotSummary | null; disabled: boolean
  start: (request: PlanRequest) => void
}) {
  const match = bot && backupMatch(status, bot)
  const slug = match?.slug
  const name = bot && short(bot.name, 200)
  if (match?.ambiguous) return <Text>{'More than one saved backup matches ' + name + '.'}</Text>
  if (!slug) {
    const saved = status.bots.filter(item => item.slug !== null)
    return <Stack>
      <Text>{bot ? 'No backup found for ' + name + '.' : 'Open a bot in Orca to restore it.'}</Text>
      {saved.length > 0 && <Stack>
        <Text>Saved bots in this backup:</Text>
        <Paged id="saved-bots" items={saved} render={page => page.map(item =>
          <Text key={item.slug!}>{short(item.name, 200)}</Text>)}/>
        <Text muted>Create a bot in Orca with that name, open it, and restore here.</Text>
      </Stack>}
    </Stack>
  }
  const overwrite = read(overwriteLocal)
  return <Card>
    <Text muted>Bot</Text>
    <Heading level={3}>{name}</Heading>
    <Button icon="download" tone="accent" disabled={disabled} onPress={() => {
      if (overwrite !== read(overwriteLocal)) return
      set(overwriteLocal, false)
      start(restoreRequest(slug, overwrite))
    }}>{overwrite ? 'Overwrite ' + name + ' on this computer' : 'Restore ' + name}</Button>
    <Collapsible title="Options">
      <Switch label="Overwrite local copy" checked={overwrite} disabled={disabled}
        onChange={value => set(overwriteLocal, value)}/>
      {overwrite && <Text tone="warning">Replaces this computer's instructions, skills, and memory for {name} with the backup copy, including removing local-only skills and memory files. Overwritten files are backed up locally first.</Text>}
    </Collapsible>
  </Card>
}

export function SyncBot({ status, bot, disabled, blocked, start, settings }: {
  status: StatusSnapshot; bot: LocalBotSummary; disabled: boolean; blocked: boolean
  start: (request: PlanRequest) => void; settings: () => void
}) {
  const draft = read(share)
  const change = (patch: Partial<Share>) => update(share, old => ({ ...old, ...patch }))
  const projects = status.localProjects ?? []
  // Keep the private option distinct even if Orca supplies a matching project ID.
  let backupKey = ':private'
  while (projects.some(item => item.orcaRepoId === backupKey)) backupKey += ':'
  const options = projects.map(project => ({ value: project.orcaRepoId, label: short(project.name, 200) }))
  const url = status.settings.privateRepoUrl
  if (url) {
    const parsed = parseRepoUrl(url)
    const name = parsed.ok ? parsed.value.replace(/\/$/, '').split(/[/:]/).pop()?.replace(/\.git$/, '') : null
    options.unshift({ value: backupKey, label: 'Private backup' + (name ? ' · ' + short(name, 200) : '') })
  }
  const selected = options.find(option => option.value === draft.projectId) ?? options[0]
  const project = projects.find(item => item.orcaRepoId === selected?.value)
  const saved = status.bots.find(item => item.orcaId === bot.orcaBotId && item.slug)
  const restoreSlug = backupMatch(status, bot).slug
  const canOverwrite = !saved || saved.source?.kind === 'private'
  const slug = project ? draft.slug ?? bot.suggestedSlug : saved?.slug ?? bot.suggestedSlug
  const baseRef = draft.baseRef ?? project?.baseRef ?? 'main'
  const validSlug = parseSlug(slug).ok
  const name = short(bot.name, 200)
  const manifest: BotManifestDraft = {
    schemaVersion: 1, slug, name: bot.name, agent: bot.agent, purpose: project ? draft.purpose.trim() || null : null,
    model: null, effort: null, codeWork: null, questions: null, tools: []
  }
  return <Stack>
    <Text muted>Bot</Text>
    <Heading level={3}>{name}</Heading>
    {selected ? <Select label="Project" value={selected.value} options={options} disabled={disabled}
      onChange={projectId => set(share, { ...initial, projectId })}/>
      : <Text muted>To share a bot, first add a project with an online Git repository to Orca.</Text>}
    {selected?.value === backupKey && (!status.repo
      ? <Button disabled={disabled} onPress={settings}>Finish setup</Button>
      : <Stack>
        <Row wrap>
          <Button icon="upload" disabled={disabled || blocked || !!saved && !saved.source}
            onPress={() => {
              const overwrite = canOverwrite && draft.overwrite
              if (draft.overwrite) change({ overwrite: false })
              start({ kind: 'save', projects: [], bots: [{
                orcaBotId: bot.orcaBotId, slug, source: saved?.source ?? { kind: 'private' },
                manifest: saved ? null : manifest,
                ...(overwrite ? { overwrite: true } : {})
              }] })
            }}>{canOverwrite && draft.overwrite ? 'Overwrite ' + name + ' in backup' : 'Save ' + name}</Button>
          <Button icon="download" disabled={disabled || blocked || !restoreSlug}
            onPress={() => { if (restoreSlug) start(restoreRequest(restoreSlug)) }}>
            Restore {name}
          </Button>
        </Row>
        {!saved && <Text muted>First save uses Orca defaults.</Text>}
        {canOverwrite && <Collapsible title="Options">
          <Switch label="Overwrite backup copy" checked={draft.overwrite}
            onChange={overwrite => change({ overwrite })}/>
          {draft.overwrite && <Text tone="warning">{overwriteWarning}</Text>}
        </Collapsible>}
      </Stack>)}
    {project && <Stack>
      <Button icon="upload" disabled={disabled || !validSlug || !baseRef.trim()}
        onPress={() => start({ kind: 'publish-blueprint', projectRepoUrl: project.repoUrl,
          baseRef: baseRef.trim(), botSlug: slug,
          bot: { orcaBotId: bot.orcaBotId, replaceSettings: draft.replace, manifest }
        })}>Share {name}</Button>
      <Text muted>Anyone who can see this project can read the bot's instructions, skills and settings. Memory is never shared.</Text>
      <Collapsible title="Options">
        <Input label="Project branch" maxLength={200} value={baseRef}
          onChange={baseRef => change({ baseRef, replace: false })}/>
        <Input label="Short name" maxLength={64} value={slug} invalid={!validSlug}
          onChange={slug => change({ slug, replace: false })}/>
        {!validSlug && <Text tone="warning">Use lowercase letters, numbers and single hyphens.</Text>}
        <Input label="Purpose (optional)" maxLength={2000} value={draft.purpose} onChange={purpose => change({ purpose })}/>
        <Text muted>Leave it blank to keep the purpose already shared. For a new bot, Menagerie fills it in from SOUL.md, or from the bot’s name.</Text>
        <Switch label="Replace saved settings" checked={draft.replace} onChange={replace => change({ replace })}/>
        {draft.replace
          ? <Text tone="warning">If the project already shares this bot, its agent becomes {short(bot.agent, 200)}. Its model, effort, work choices and tools are reset.</Text>
          : <Text muted>If the project already shares this bot, its settings and tools stay the same.</Text>}
      </Collapsible>
    </Stack>}
  </Stack>
}
