import { atom, Button, Callout, read, Row, set, Stack, Text, update, type OrcaNode } from 'orca'
import type { BackupFolderState, SyncState } from '../protocol.ts'
import { hasCredential } from '../core/model.ts'

export const stateLabel: Record<SyncState, string> = {
  in_sync: 'Up to date', local_changes: 'Changed here', remote_changes: 'Changed online',
  conflict: 'Changes disagree', not_installed: 'Missing here', not_saved: 'Never saved',
  unknown: 'Not checked'
}

export const folderLabel: Record<BackupFolderState, string> = {
  not_created: 'Not cloned yet', up_to_date: 'Synced', behind: 'Update available',
  dirty: 'Has local edits', diverged: 'Differs from online copy', conflict: 'Folder conflict'
}

export function short(value: string, max = 1000) {
  return value.length > max ? value.slice(0, max - 1) + '…' : value
}

const pages = atom<Record<string, number>>({})
export function resetPages() {
  set(pages, {})
}

export function Paged<T>({ id, items, render, size = 6 }: {
  id: string
  items: readonly T[]
  render: (slice: readonly T[], offset: number) => OrcaNode
  size?: number
}) {
  const last = Math.max(0, Math.ceil(items.length / size) - 1)
  const page = Math.min(read(pages)[id] ?? 0, last)
  const move = (index: number) => update(pages, old => ({ ...old, [id]: index }))
  const start = page * size
  return <Stack gap="sm">
    {render(items.slice(start, start + size), start)}
    {last > 0 && <Row wrap align="center">
      <Button size="sm" disabled={!page} onPress={() => move(page - 1)}>Previous</Button>
      <Text>{page + 1} of {last + 1}</Text>
      <Button size="sm" disabled={page === last} onPress={() => move(page + 1)}>Next</Button>
    </Row>}
  </Stack>
}

const labels: Record<string, string> = {
  privateRepoUrl: 'Private repository URL', projectsRoot: 'Projects folder',
  backupParentDir: 'Backup folder location',
  orcaCliPath: 'Orca command-line tool path', repoUrl: 'Repository URL',
  projects: 'Projects', bots: 'Bots', slug: 'Short name', tools: 'Tools',
  directory: 'Project folder', baseRef: 'Starting branch'
}

export function location(path: string) {
  if (path === 'secret_detected') return 'Secret scan'
  if (hasCredential(path)) return 'Hidden location'
  if (!path.startsWith('$')) return short(path)
  return path.slice(1).split('.').filter(Boolean).map(part => {
    const [, field, index] = part.match(/^(\w+)(?:\[(\d+)\])?$/) ?? []
    const name = labels[field] ?? 'Configuration'
    return index === undefined ? name : name + ' ' + (Number(index) + 1)
  }).join(' · ') || 'Configuration'
}

export function safeMessage(message: string) {
  return hasCredential(message.slice(0, 2048)) ? 'Sensitive details hidden. Check your sign-in settings.'
    : short(message.slice(0, 2048).replace(/\$\.[\w.[\]]+/g, location))
}

export function Problem({ message, path }: { message: string; path?: string }) {
  if (/secret_detected/i.test(message) || path === 'secret_detected') {
    return <Conflict path={path ?? 'Secret scan'} message={message}/>
  }
  return <Callout tone="danger" title="Needs attention">
    {path && <Text>{location(path)}</Text>}
    <Text>{safeMessage(message)}</Text>
  </Callout>
}

export function Conflict({ message, path }: { message: string; path: string }) {
  if (!/secret_detected|possible secret|secret detected|secret found/i.test(message + ' ' + path)) {
    return <Problem message={message} path={path}/>
  }
  const rule = message.match(/private key|password|access token|api[ _-]?key|token/i)
  const line = message.match(/\bline\s*[:#]?\s*(\d+)/i)?.[1]
  return <Callout tone="danger" title="Remove the secret before continuing">
    <Text>{location(path)}</Text>
    <Text>{line ? 'Line ' + line + ' · ' : ''}{rule?.[0] ?? 'Possible credential'}</Text>
  </Callout>
}
