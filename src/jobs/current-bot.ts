import type { OrcaWorkerApi } from 'orca/worker'
import type { BotFileStore, OrcaCli } from '../core/ports.ts'
import type { LocalState } from '../core/model.ts'
import type { CurrentBotResult } from '../protocol.ts'
import { suggestSlug } from './status.ts'

type Sources = {
  host: OrcaWorkerApi['host']
  cli: Pick<OrcaCli, 'listBots' | 'listWorktrees'>
  files: Pick<BotFileStore, 'identify'>
  localState: LocalState
}
type Unavailable = Extract<CurrentBotResult, { kind: 'unavailable' }>['reason']
type Folder = { path: string; hostId: string | null; home: boolean }

/** Orca names the focused workspace, not its bot. Prove the rest, and never fall back to a name or an earlier bot. */
export async function resolveCurrentBot({ host, cli, files, localState }: Sources,
  seen: string | null = null): Promise<CurrentBotResult> {
  let workspaceId: string | null = null
  const unavailable = (reason: Unavailable): CurrentBotResult => ({ kind: 'unavailable', workspaceId, reason })
  const notBot = (): CurrentBotResult => ({ kind: 'not_bot', workspaceId, reason: 'not_bot_workspace' })
  const focused = async () => (await host.call('workspace.readContext'))?.workspaceId || null

  // `worktree ps` also marks bots' homes. It covers long lists and Orca versions without `workspace.list`.
  async function fromCli(id: string): Promise<Folder[] | 'truncated'> {
    const { worktrees, truncated } = await cli.listWorktrees()
    const rows = worktrees.filter(tree => tree.id === id)
    return !rows.length && truncated ? 'truncated'
      : rows.map(({ path, hostId, botHome }) => ({ path, hostId, home: botHome }))
  }
  async function find(id: string) {
    if (!host.has('workspace.list')) return fromCli(id)
    const { workspaces, truncated } = await host.call('workspace.list')
    const rows = workspaces.filter(item => item.id === id)
    return !rows.length && truncated ? fromCli(id)
      : rows.map(({ path, hostId, kind }) => ({ path, hostId, home: kind === 'folder' }))
  }

  try {
    if (!host.has('workspace.readContext')) return unavailable('host_unavailable')
    workspaceId = await focused()
    if (seen && workspaceId !== seen) return unavailable('mismatch')
    if (!workspaceId) return { kind: 'not_bot', workspaceId, reason: 'no_workspace' }
    const found = await find(workspaceId)
    if (found === 'truncated') return unavailable('truncated')
    if (found.length > 1) return unavailable('ambiguous')
    // Bots' homes are always folders. The CLI names other workspaces differently, so they may not be found.
    if (!found.length) return workspaceId.startsWith('folder:') ? unavailable('mismatch') : notBot()
    const { path, hostId, home } = found[0]
    if (!home) return notBot()
    // Orca records no host for folders on this computer.
    if (hostId !== null && hostId !== 'local') return unavailable('remote_host')
    const folder = await files.identify(path)
    if (folder.kind === 'outside') return notBot()
    if (folder.kind !== 'bot') return unavailable(folder.kind === 'ambiguous' ? 'ambiguous' : 'mismatch')
    const bots = (await cli.listBots()).filter(bot => bot.id === folder.orcaBotId)
    if (bots.length !== 1) return unavailable(bots.length ? 'ambiguous' : 'mismatch')
    // The user can switch bots while the lookups run.
    if (await focused() !== workspaceId) return unavailable('mismatch')
    const { id, name, agent } = bots[0]
    return { kind: 'bot', workspaceId, bot: { orcaBotId: id, name, agent,
      suggestedSlug: localState.bots.find(row => row.orcaBotId === id)?.slug ?? suggestSlug(name) } }
  } catch {
    return unavailable('host_unavailable')
  }
}
