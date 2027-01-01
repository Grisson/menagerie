import { MenagerieError } from '../../core/model.ts'
import type { AvailableAgentInfo, OrcaBot, OrcaCli, OrcaRepo, RunOptions } from '../../core/ports.ts'
import { alreadyForgotten, discover, failed, object, result, runCli, type Runner } from './discovery.ts'

function string(value: unknown) {
  if (typeof value !== 'string' || !value) throw failed()
  return value
}

function rows(value: unknown) {
  if (!Array.isArray(value)) throw failed()
  return value.map(object)
}

function choices(value: unknown): OrcaBot['choices'] {
  if (value == null) return null
  const { codeWork, questions } = object(value)
  if ((codeWork !== 'self' && codeWork !== 'workers') ||
      (questions !== 'chat' && questions !== 'needs-you')) throw failed()
  return { codeWork, questions }
}

function repo(value: unknown): OrcaRepo {
  const { id, displayName, path, kind, worktreeBaseRef, baseRef: fallback, gitRemoteIdentity } = object(value)
  const baseRef = worktreeBaseRef ?? fallback
  if (kind !== 'git' && kind !== 'folder') throw failed()
  const url = gitRemoteIdentity == null ? null : object(gitRemoteIdentity).remoteUrl
  return { id: string(id), name: string(displayName), path: string(path), kind,
    ...(typeof baseRef === 'string' && baseRef ? { baseRef } : {}),
    remoteUrl: url == null ? null : string(url) }
}

function argument(value: string) {
  if (!value || value.startsWith('-') || value.includes('\0')) {
    throw new MenagerieError('invalid_input', 'Unsafe Orca command argument.')
  }
  return value
}

function flags(values: Record<string, string | null>) {
  return Object.entries(values).flatMap(([name, value]) => value === null ? [] : ['--' + name, argument(value)])
}

function busy(state: unknown) {
  return state !== 'idle' && state !== 'done' && state !== 'settled'
}

export function createOrcaCli(options: Partial<RunOptions> & {
  orcaCliPath?: string | null
  timeoutMs?: number
  runner?: Runner
} = {}): OrcaCli & {
  isBotBusy(name: string): Promise<boolean>
  forgetBotMemory(name: string, fact: string): Promise<void>
} {
  const runner = options.runner ?? runCli
  const runOptions = {
    signal: options.signal ?? null, onSpawn: options.onSpawn ?? null, timeoutMs: options.timeoutMs ?? 30000
  }
  let verified: Awaited<ReturnType<typeof discover>> | null = null
  async function cli() {
    return verified ??= await discover(options.orcaCliPath ?? null, runner, runOptions)
  }
  async function call(...args: string[]) {
    const { file } = await cli()
    try {
      const raw = await runner(file, [...args, '--environment', 'local', '--json'], runOptions)
      if (args.slice(0, 3).join(' ') === 'bot memory forget' && alreadyForgotten(raw)) return {}
      return result(raw)
    } catch (error) {
      if (error instanceof MenagerieError) throw error
      throw failed()
    }
  }
  async function set(name: string, values: Record<string, string | null>) {
    const args = flags(values)
    if (args.length) await call('bot', 'set', '--bot', argument(name), ...args)
  }
  return {
    async version() { return (await cli()).version },
    async listBots() {
      return rows((await call('bot', 'list')).bots).map(bot => {
        if (typeof bot.paused !== 'boolean') throw failed()
        return { id: string(bot.id), name: string(bot.name), agent: string(bot.agent),
          paused: bot.paused, choices: choices(bot.choices) }
      })
    },
    async isBotBusy(name) {
      const chats = rows((await call('bot', 'chats', '--bot', argument(name))).chats)
      if (chats.some(chat => busy(chat.lastTurn && object(chat.lastTurn).state))) return true
      const ids = new Set(chats.map(chat => string(chat.id)))
      const ps = await call('worktree', 'ps')
      if (ps.truncated) return true
      let observed = ids.size > 0
      for (const tree of rows(ps.worktrees)) {
        for (const agent of rows(tree.agents)) {
          if (tree.bot === name || tree.botName === name || agent.botName === name ||
              ids.has(String(agent.orcaSessionId))) {
            observed = true
            if (busy(agent.state)) return true
          }
        }
      }
      return !observed
    },
    async offerBot({ name, purpose, agent, model, effort }) {
      await call('bot', 'create', '--offer', ...flags({ name, purpose, agent, model, effort }))
    },
    setBotLaunch(name, { agent, model, effort }) { return set(name, { agent, model, effort }) },
    setBotWorkChoices(name, { codeWork, questions }) { return set(name, { 'code-work': codeWork, questions }) },
    async addBotTool(bot, { name, target }) {
      await call('bot', 'tools', 'add', argument(target), ...flags({ name, bot }))
    },
    async listBotToolNames(name) {
      return rows((await call('bot', 'tools', '--bot', argument(name))).own).map(tool => string(tool.name))
    },
    async forgetBotMemory(bot, fact) {
      await call('bot', 'memory', 'forget', ...flags({ bot, fact }))
    },
    async listRepos() { return rows((await call('repo', 'list')).repos).map(repo) },
    async listWorktrees() {
      const ps = await call('worktree', 'ps')
      return { truncated: ps.truncated !== false, worktrees: rows(ps.worktrees).map(tree => ({
        id: string(tree.worktreeId), path: string(tree.path), botHome: tree.botHome === true,
        hostId: tree.hostId == null ? null : string(tree.hostId)
      })) }
    },
    async addRepo(path) {
      const added = await call('repo', 'add', '--path', argument(path))
      return repo(added.repo ?? added)
    },
    async setBaseRef(id, ref) {
      await call('repo', 'set-base-ref', '--repo', 'id:' + argument(id), '--ref', argument(ref))
    },
    async listAvailableAgents() {
      try {
        const { file } = await cli()
        const raw = await runner(file, ['agent', 'models', '--environment', 'local', '--json'], runOptions)
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { return null }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
        const envelope = parsed as Record<string, unknown>
        if (envelope.ok !== true || !Array.isArray(envelope.result)) return null
        const agents: AvailableAgentInfo[] = []
        for (const row of envelope.result) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) continue
          const entry = row as Record<string, unknown>
          if (typeof entry.agent !== 'string' || !entry.agent.trim()) continue
          const agent = entry.agent.trim()
          const hasError = entry.error !== undefined && entry.error !== null && entry.error !== false && entry.error !== ''
          const seen = new Set<string>()
          if (Array.isArray(entry.models)) {
            for (const item of entry.models) {
              if (!item || typeof item !== 'object' || Array.isArray(item)) continue
              const model = item as Record<string, unknown>
              if (typeof model.id === 'string' && model.id.trim()) seen.add(model.id.trim())
              if (typeof model.resolvedModel === 'string' && model.resolvedModel.trim()) {
                seen.add(model.resolvedModel.trim())
              }
            }
          }
          const models = [...seen]
          agents.push({ agent, models, modelsKnown: !hasError && models.length > 0 })
        }
        return agents
      } catch (error) {
        if (error instanceof MenagerieError && error.code === 'cancelled') throw error
        return null
      }
    }
  }
}
