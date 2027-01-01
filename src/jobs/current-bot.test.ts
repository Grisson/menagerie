import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createBotFileStore } from '../adapters/files/bots.ts'
import { resolveCurrentBot } from './current-bot.ts'

const home = 'folder:fern'
const fern = { id: 'bot1', name: 'Fern', agent: 'codex', paused: false, choices: null }

function setup(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'menagerie-current-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'bots')
  const path = join(root, 'fern')
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'bot.json'), '{"id":"bot1"}')
  const row = { id: home, kind: 'folder', name: 'Renamed', path, branch: null, hostId: null as string | null }
  const state = {
    methods: ['workspace.readContext', 'workspace.list'],
    context: { workspaceId: home, branch: '', displayName: 'Otto', terminals: [] } as object | null,
    list: { workspaces: [row], truncated: false },
    ps: { worktrees: [] as { id: string; path: string; hostId: string | null; botHome: boolean }[], truncated: false },
    bots: [fern, { ...fern, id: 'bot2', name: 'Otto' }],
    saved: [] as { slug: string; orcaBotId: string; syncedDigest: null }[],
    calls: [] as string[], onBots: () => {}
  }
  const host = {
    has: (method: string) => state.methods.includes(method),
    async call(method: string) {
      state.calls.push(method)
      if (!state.methods.includes(method)) throw new Error('unknown_method')
      return method === 'workspace.list' ? state.list : state.context
    }
  }
  const resolve = (seen?: string | null) => resolveCurrentBot({
    host: host as unknown as Parameters<typeof resolveCurrentBot>[0]['host'],
    files: createBotFileStore(join(temp, 'data'), root),
    localState: { schemaVersion: 1, projects: [], bots: state.saved, lastSyncedAt: null, lastSyncedCommit: null },
    cli: {
      async listBots() { state.onBots(); return state.bots },
      async listWorktrees() { state.calls.push('ps'); return state.ps }
    }
  }, seen)
  const fails = async (reason: string, seen?: string) => assert.deepEqual(await resolve(seen),
    { kind: 'unavailable', workspaceId: (state.context as { workspaceId?: string } | null)?.workspaceId ?? null, reason })
  return { temp, root, path, row, state, resolve, fails }
}

const bot = { kind: 'bot', workspaceId: home,
  bot: { orcaBotId: 'bot1', name: 'Fern', agent: 'codex', suggestedSlug: 'fern' } }
const notBot = { kind: 'not_bot', workspaceId: home, reason: 'not_bot_workspace' }

test('a local bot home resolves by id, whatever its workspace is called', async t => {
  const { row, state, resolve } = setup(t)
  for (const hostId of [null, 'local']) {
    row.hostId = hostId
    assert.deepEqual(await resolve(home), bot)
    assert.deepEqual(await resolve(), bot)
  }
  assert.ok(!state.calls.includes('ps'))
  state.saved = [{ slug: 'garden', orcaBotId: 'bot1', syncedDigest: null }]
  const saved = await resolve()
  assert.equal(saved.kind === 'bot' && saved.bot.suggestedSlug, 'garden')
})

test('worktrees, ordinary folders and no workspace are not bots', async t => {
  const { row, state, resolve, temp } = setup(t)
  row.kind = 'worktree'
  assert.deepEqual(await resolve(), notBot)
  row.kind = 'folder'
  for (const path of [temp, join(temp, 'bots-other', 'fern')]) {
    row.path = path
    assert.deepEqual(await resolve(), notBot)
  }
  for (const context of [null, { branch: '', displayName: 'Fern', terminals: [] }]) {
    state.context = context
    assert.deepEqual(await resolve(), { kind: 'not_bot', workspaceId: null, reason: 'no_workspace' })
  }
})

test('a stale caller, a switch during lookup and an unknown folder fail closed', async t => {
  await setup(t).fails('mismatch', 'folder:otto')
  const switched = setup(t)
  switched.state.onBots = () => { switched.state.context = { workspaceId: 'folder:otto' } }
  assert.deepEqual(await switched.resolve(), { kind: 'unavailable', workspaceId: home, reason: 'mismatch' })
  const unknown = setup(t)
  unknown.state.list.workspaces = []
  await unknown.fails('mismatch')
})

test('remote hosts and duplicate workspaces fail closed', async t => {
  const { row, state, fails } = setup(t)
  for (const hostId of ['ssh:box', 'runtime:server']) {
    row.hostId = hostId
    await fails('remote_host')
  }
  row.hostId = null
  state.list.workspaces = [row, { ...row, hostId: 'ssh:box' }]
  await fails('ambiguous')
})

test('a missing, broken, unknown or shared bot id fails closed', async t => {
  const { root, path, state, fails } = setup(t)
  const file = join(path, 'bot.json')
  for (const text of ['{', 'null', '{}', '{"id":""}', '{"id":1}', '{"id":"gone"}']) {
    writeFileSync(file, text)
    await fails('mismatch')
  }
  rmSync(file)
  await fails('mismatch')
  writeFileSync(file, '{"id":"bot1"}')
  state.bots = [fern, { ...fern }]
  await fails('ambiguous')
  state.bots = [fern]
  mkdirSync(join(root, 'copy'))
  writeFileSync(join(root, 'copy', 'bot.json'), '{"id":"bot1"}')
  await fails('ambiguous')
})

test('a link out of the bots folder fails closed', async t => {
  const { temp, root, row, fails } = setup(t)
  const outside = join(temp, 'outside')
  mkdirSync(join(outside, 'deep'), { recursive: true })
  for (const dir of [outside, join(outside, 'deep')]) writeFileSync(join(dir, 'bot.json'), '{"id":"bot2"}')
  symlinkSync(outside, join(root, 'link'), 'junction')
  row.path = join(root, 'link')
  await fails('mismatch')
  row.path = join(root, 'link', 'deep')
  await fails('mismatch')
})

test('a long list or an older Orca falls back to homes the CLI marks', async t => {
  const { path, state, resolve, fails } = setup(t)
  const tree = { id: home, path, hostId: 'local' as string | null, botHome: true }
  state.list = { workspaces: [], truncated: true }
  state.ps = { worktrees: [], truncated: true }
  await fails('truncated')
  for (const older of [false, true]) {
    if (older) state.methods = ['workspace.readContext']
    state.ps = { worktrees: [tree], truncated: true }
    assert.deepEqual(await resolve(), bot)
    state.ps.worktrees = [{ ...tree, botHome: false }]
    assert.deepEqual(await resolve(), notBot)
    state.ps.worktrees = [{ ...tree, hostId: 'ssh:box' }]
    await fails('remote_host')
  }
  state.ps = { worktrees: [], truncated: false }
  await fails('mismatch')
  state.context = { workspaceId: 'identity:worktree' }
  assert.deepEqual(await resolve(), { ...notBot, workspaceId: 'identity:worktree' })
})

test('a host or CLI failure is unavailable, not an error', async t => {
  const { state, fails } = setup(t)
  state.onBots = () => { throw new Error('offline') }
  await fails('host_unavailable')
  state.methods = []
  state.context = null
  await fails('host_unavailable')
})
