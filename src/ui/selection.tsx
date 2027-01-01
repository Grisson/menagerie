import { atom, Button, Card, Checkbox, Heading, Input, read, Select, set, Stack, Switch, Text, update } from 'orca'
import { hasCredential, parseBinding, parseSlug, repoPaths, type BotTool, type BotManifest, type PlanRequest } from '../core/model.ts'
import type { ItemStatus, StatusSnapshot } from '../protocol.ts'
import { Paged, short, stateLabel } from './common.tsx'

type Mode = 'save' | 'restore'
type Draft = {
  selected: boolean
  slug: string
  edit: boolean
  publish: boolean | null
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
      // T1 omits the binding. Accept a validated source when available, otherwise ask.
      const binding = bot && item.slug && 'source' in item
        ? parseBinding({ schemaVersion: 1, slug: item.slug, source: item.source }) : null
      const source = binding?.ok ? binding.value.source : null
      const key = JSON.stringify([status.repo?.url, mode, bot, item.orcaId, item.slug, source])
      const draft: Draft = read(drafts)[key] ?? {
        selected: mode === 'restore',
        slug: item.slug ?? item.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
        edit: !item.slug, tools: [],
        publish: source ? source.kind === 'workspace' : item.slug && bot ? null : false,
        project: source?.kind === 'workspace' ? source.projectSlug : '', agent: '', purpose: '',
        model: '', effort: '', codeWork: null, questions: null
      }
      function change(patch: Partial<Draft>) {
        update(drafts, old => ({ ...old, [key]: { ...(old[key] ?? draft), ...patch } }))
      }
      return { item, bot, key, draft, change }
    })
  }
  return [...group(status.projects, false), ...group(status.bots, true)]
}

export function needsDestination(status: StatusSnapshot) {
  return choices(status, 'save').some(({ draft }) => draft.selected && draft.publish === null)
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
      botSlugs: bots.map(row => row.draft.slug),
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
      } : null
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
    <Heading>{save ? 'Save to your private repository' : 'Restore on this computer'}</Heading>
    <Text>{save ? 'Choose projects and bots. Give each new item a short name with lowercase letters, numbers and hyphens.'
      : 'Choose what to restore. Review each path before applying.'}</Text>
    <Text>{rows.filter(row => row.draft.selected).length} of {rows.length} selected</Text>
    <Paged id={mode} items={rows} size={4} render={page => page.map(row => {
      const { item, key, draft, bot, change } = row
      const label = bot ? 'Bot' : !save && !item.orcaId ? 'Clone project' : 'Project'
      return <Card key={key}>
        <Checkbox label={label + ' · ' + short(item.name, 200)} description={stateLabel[item.state]}
          checked={draft.selected} onChange={selected => change({ selected })}/>
        {item.slug && <Text muted>{item.slug}</Text>}
        {save && draft.selected && <Stack>
          {!item.slug && <Input label="Short name" maxLength={64} value={draft.slug}
            onChange={slug => change({ slug })}/>}
          {bot && <Stack>
            {item.slug && <Switch label="Replace saved settings" checked={draft.edit}
              onChange={edit => change({ edit })}/>}
            {draft.edit && <BotFields {...row}/>}
            <Switch label="Publish a bot blueprint" checked={draft.publish === true}
              onChange={publish => change({ publish })}/>
            {draft.publish === null ? <Stack>
              <Text>Orca did not report where this blueprint lives. Choose its current destination to keep it there.</Text>
              <Button onPress={() => change({ publish: false })}>Use private repository</Button>
            </Stack> : draft.publish ? <Stack>
              <Text>Share instructions, settings and skills with the project. Memory stays private.</Text>
              <Input label="Project short name" maxLength={64} value={draft.project}
                onChange={project => change({ project })}/>
            </Stack> : <Text muted>The blueprint will live in your private repository.</Text>}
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
  botId: string
  projectId: string
  /** null until typed over, so the suggestions for the chosen bot and project are used. */
  slug: string | null
  baseRef: string | null
  purpose: string
  replace: boolean
}
export const share = atom<Share>({ botId: '', projectId: '', slug: null, baseRef: null, purpose: '', replace: false })

/** What the sharing form holds, or null until both a bot and a project are chosen. */
function sharing(status: StatusSnapshot) {
  const draft = read(share)
  const bot = status.localBots?.find(item => item.orcaBotId === draft.botId)
  const project = status.localProjects?.find(item => item.orcaRepoId === draft.projectId)
  if (!bot || !project) return null
  const slug = draft.slug ?? bot.suggestedSlug
  const baseRef = draft.baseRef ?? project.baseRef ?? 'main'
  return { draft, bot, project, slug, baseRef }
}

export function publishRequest(status: StatusSnapshot): Extract<PlanRequest, { kind: 'publish-blueprint' }> | null {
  const form = sharing(status)
  if (!form) return null
  const { draft, bot, project, slug, baseRef } = form
  return {
    kind: 'publish-blueprint', projectRepoUrl: project.repoUrl, baseRef: baseRef.trim(), botSlug: slug,
    // The worker checks the online branch and keeps settings it already shares unless replaceSettings is true.
    bot: { orcaBotId: bot.orcaBotId, replaceSettings: draft.replace, manifest: {
      schemaVersion: 1, slug, name: bot.name, agent: bot.agent, purpose: draft.purpose.trim() || null,
      model: null, effort: null, codeWork: null, questions: null, tools: []
    } }
  }
}

export function ShareBot({ status, disabled, preview }: {
  status: StatusSnapshot; disabled: boolean; preview: () => void
}) {
  const bots = status.localBots ?? []
  const projects = status.localProjects ?? []
  const draft = read(share)
  const form = sharing(status)
  const change = (patch: Partial<Share>) => update(share, old => ({ ...old, ...patch }))
  const validSlug = !form || parseSlug(form.slug).ok
  return <Stack>
    <Heading level={3}>Share a bot in a project</Heading>
    {!bots.length || !projects.length ? <Text muted>{bots.length
      ? 'To share a bot, first add a project with an online Git repository to Orca. Then check status.'
      : projects.length ? 'To share a bot, first create one in Orca. Then check status.'
      : 'To share a bot, you need a bot and a project with an online Git repository in Orca.'}</Text> : <Stack>
      <Text>Add a bot’s instructions, skills and settings to a project. You do not need a private backup repository.</Text>
      <Select label="Bot" placeholder="Choose a bot" value={draft.botId}
        options={bots.map(bot => ({ value: bot.orcaBotId, label: short(bot.name, 200) + ' · ' + short(bot.agent, 200) }))}
        onChange={botId => change({ botId, slug: null, purpose: '', replace: false })}/>
      <Select label="Project" placeholder="Choose a project" value={draft.projectId}
        options={projects.map(project => ({ value: project.orcaRepoId,
          label: short(project.name, 200) + (project.baseRef ? ' · ' + short(project.baseRef, 200) : '') }))}
        onChange={projectId => change({ projectId, baseRef: null, replace: false })}/>
      {form && <Stack>
        <Input label="Project branch" maxLength={200} value={form.baseRef}
          onChange={baseRef => change({ baseRef, replace: false })}/>
        <Input label="Short name" maxLength={64} value={form.slug} invalid={!validSlug}
          onChange={slug => change({ slug, replace: false })}/>
        {!validSlug && <Text tone="warning">Use lowercase letters, numbers and single hyphens.</Text>}
        <Input label="Purpose (optional)" maxLength={2000} value={draft.purpose} onChange={purpose => change({ purpose })}/>
        <Text muted>Leave it blank to keep the purpose already shared. For a new bot, Menagerie fills it in from SOUL.md, or from the bot’s name.</Text>
        <Switch label="Replace saved settings" checked={draft.replace} onChange={replace => change({ replace })}/>
        {draft.replace
          ? <Text tone="warning">If the project already shares this bot, its agent becomes {short(form.bot.agent, 200)}. Its model, effort, work choices and tools are reset.</Text>
          : <Text muted>If the project already shares this bot, its settings and tools stay the same.</Text>}
      </Stack>}
      <Button icon="upload" disabled={disabled || !form || !validSlug || !form.baseRef.trim()}
        onPress={preview}>Preview publish</Button>
    </Stack>}
  </Stack>
}
