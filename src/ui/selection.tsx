import { atom, Button, Card, Checkbox, Heading, Input, read, Select, Stack, Switch, Text, update } from 'orca'
import { hasCredential, parseBinding, repoPaths, type BotTool, type BotManifest, type PlanRequest } from '../core/model.ts'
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

export function selection(status: StatusSnapshot, mode: Mode): Extract<PlanRequest, { kind: Mode }> {
  const selected = choices(status, mode).filter(row => row.draft.selected)
  const bots = selected.filter(row => row.bot)
  const projects = selected.filter(row => !row.bot)
  if (mode === 'restore') return {
    kind: mode,
    projectSlugs: projects.map(row => row.draft.slug),
    botSlugs: bots.map(row => row.draft.slug)
  }
  return {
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

export function Selection({ status, mode }: { status: StatusSnapshot; mode: Mode }) {
  const rows = choices(status, mode)
  const save = mode === 'save'
  return <Stack>
    <Heading>{save ? 'Save to your private repository' : 'Restore on this computer'}</Heading>
    <Text>{save ? 'Choose projects and bots. Give each new item a short name with lowercase letters, numbers and hyphens.'
      : 'Choose what to restore. Missing projects will be copied into your Projects folder. Review each path before applying.'}</Text>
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
  </Stack>
}
