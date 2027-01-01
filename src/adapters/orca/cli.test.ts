import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { MenagerieError } from '../../core/model.ts'
import { test } from 'node:test'
import { createOrcaCli } from './cli.ts'
import { candidates, runCli, type Runner } from './discovery.ts'

const status = { app: { running: true }, target: { kind: 'local' } }
const json = (result: unknown) => JSON.stringify({ ok: true, result })

function fake(...responses: unknown[]) {
  const calls: string[][] = []
  const runner: Runner = async (_, args) => {
    if (args[0] === '--version') return '1.4.328\n'
    calls.push(args)
    if (args[0] === 'status') return json(status)
    const response = responses.shift()
    if (response instanceof Error) throw response
    return typeof response === 'string' ? response : json(response ?? {})
  }
  return { calls, cli: createOrcaCli({ orcaCliPath: process.execPath, runner }) }
}

test('Linux ignores bare orca and both screen-reader paths, even with traversal', () => {
  for (const path of ['orca', '/bin/orca', '/usr/bin/orca', '/usr/local/../bin/orca']) {
    const paths = candidates(path, { ORCA_CLI_COMMAND: path }, 'linux', '/home/test')
    assert.equal(paths[0], '/home/test/.config/orca/linux-orca-cli-shim/orca-ide')
    assert.equal(paths[1], '/home/test/.config/orca/linux-orca-cli-shim/orca')
  }
  assert.deepEqual(candidates('~/custom', { ORCA_CLI_COMMAND: '/env' }, 'linux', '/home/test').slice(0, 2),
    ['/home/test/custom', '/env'])
})

test('a version alone cannot authorize commands', async () => {
  const cli = createOrcaCli({ orcaCliPath: process.execPath, runner: async (_, args) => {
    if (args[0] === '--version') return '1.2.3'
    return json({ app: { running: true }, target: { kind: 'remote' } })
  } })
  await assert.rejects(cli.listBots(), { code: 'orca_cli_missing' })
})

test('bot choices stay absent or explicit and every command targets local', async () => {
  const bot = { id: '1', name: 'Bot', paused: false, agent: 'codex' }
  const choices = { codeWork: 'workers', questions: 'chat' }
  const { calls, cli } = fake({ bots: [bot, { ...bot, choices: null }, { ...bot, choices }] })
  assert.equal(await cli.version(), '1.4.328')
  assert.deepEqual(await cli.listBots(), [{ ...bot, choices: null }, { ...bot, choices: null }, { ...bot, choices }])
  assert.deepEqual(calls, [['status', '--environment', 'local', '--json'], ['bot', 'list', '--environment', 'local', '--json']])
})

test('launch and work choices use separate calls, memory is one literal argument', async () => {
  const { calls, cli } = fake()
  await cli.setBotLaunch('B', { agent: 'codex', model: null, effort: 'default' })
  await cli.setBotWorkChoices('B', { codeWork: 'self', questions: 'needs-you' })
  await cli.forgetBotMemory('B', 'one $fact; two')
  assert.deepEqual(calls.slice(1).map(args => args.slice(0, -3)), [
    ['bot', 'set', '--bot', 'B', '--agent', 'codex', '--effort', 'default'],
    ['bot', 'set', '--bot', 'B', '--code-work', 'self', '--questions', 'needs-you'],
    ['bot', 'memory', 'forget', '--bot', 'B', '--fact', 'one $fact; two']
  ])
  await assert.rejects(cli.forgetBotMemory('--all-bots', 'x'), { code: 'invalid_input' })
})

test('only known finished chat and agent states are idle', async () => {
  for (const state of ['done', 'idle', 'settled', 'working', 'unknown', null]) {
    const finished = ['done', 'idle', 'settled'].includes(String(state))
    for (const agent of [false, true]) {
      const { cli } = fake({ chats: [{ id: 'a', lastTurn: { state: agent ? 'done' : state } }] },
        { worktrees: [{ agents: [{ orcaSessionId: 'a', state: agent ? state : 'idle' }] }] })
      assert.equal(await cli.isBotBusy('Bot'), !finished)
    }
  }
  assert.equal(await fake({ chats: [] }, { worktrees: [] }).cli.isBotBusy('Bot'), true)
})

test('maps repository fields, excludes inherited tools and passes explicit repo selectors', async () => {
  const repo = { id: 'r', displayName: 'One', path: '/src', kind: 'git' }
  const { calls, cli } = fake({ repos: [{ ...repo, worktreeBaseRef: 'origin/main', baseRef: 'old', gitRemoteIdentity: { remoteUrl: 'url' } }] },
    { repo }, { own: [{ name: 'mine' }], inherited: [{ name: 'other' }] })
  const mapped = { id: 'r', name: 'One', path: '/src', kind: 'git', remoteUrl: 'url' }
  assert.deepEqual(await cli.listRepos(), [{ ...mapped, baseRef: 'origin/main' }])
  assert.deepEqual(await cli.addRepo('/src'), { ...mapped, remoteUrl: null })
  assert.deepEqual(await cli.listBotToolNames('B'), ['mine'])
  await cli.setBaseRef('r', 'main')
  assert.deepEqual(calls.at(-1)?.slice(0, -3), ['repo', 'set-base-ref', '--repo', 'id:r', '--ref', 'main'])
})

test('rejects invalid output and hides secrets from exceptions', async () => {
  for (const reply of ['bad', '{"ok":false}', { bots: [{}] }, new Error('token=SECRET'.repeat(1000))]) {
    await assert.rejects(fake(reply).cli.listBots(), { code: 'orca_cli_failed', message: /^((?!SECRET).){1,120}$/ })
  }
})

test('pre-cancelled commands never spawn', async () => {
  await assert.rejects(runCli('missing', [], { signal: AbortSignal.abort(), timeoutMs: 1, onSpawn: null }),
    { code: 'cancelled' })
})

test('uses platform-specific paths even when a home directory has spaces', () => {
  const windows = candidates('~/custom.cmd', {}, 'win32', 'C:/Users/Orca User')
  assert.equal(windows[0], 'C:\\Users\\Orca User\\custom.cmd')
  assert.ok(windows.some(path => path.endsWith('\\bin\\orca.cmd')))
  assert.ok(candidates(null, {}, 'darwin', '/Users/test').includes('/usr/local/bin/orca'))
})

test('offers a bot and adds its own MCP tool with literal arguments', async () => {
  const { cli, calls } = fake()
  await cli.offerBot({ name: 'B', purpose: 'Help me', agent: 'codex', model: 'x', effort: null })
  await cli.addBotTool('B', { name: 'tool', target: 'tool --example' })
  assert.deepEqual(calls.slice(1).map(args => args.slice(0, -3)), [
    ['bot', 'create', '--offer', '--name', 'B', '--purpose', 'Help me', '--agent', 'codex', '--model', 'x'],
    ['bot', 'tools', 'add', 'tool --example', '--name', 'tool', '--bot', 'B']
  ])
})

test('timeout and abort stop a spawned child', async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController()
    let spawned = false
    const [file, args] = process.platform === 'win32'
      ? ['ping.exe', ['-n', '5', '127.0.0.1']] as const
      : ['/bin/sleep', ['5']] as const
    await assert.rejects(runCli(file, [...args], {
      timeoutMs: 50, signal: controller.signal,
      onSpawn(pid) {
        spawned = pid > 1
        if (cancel) controller.abort()
      }
    }), { code: cancel ? 'cancelled' : 'timeout' })
    assert.ok(spawned)
  }
})

test('a timed-out probe falls through to the next verified candidate', async t => {
  const prior = process.env.ORCA_CLI_COMMAND
  t.after(() => {
    if (prior === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = prior
  })
  process.env.ORCA_CLI_COMMAND = process.execPath
  const calls: string[] = []
  const cli = createOrcaCli({ orcaCliPath: import.meta.filename, runner: async (file, args) => {
    calls.push(file)
    if (file === import.meta.filename) throw new MenagerieError('timeout', 'slow')
    return args[0] === '--version' ? '1.4.328' : json(status)
  } })
  assert.equal(await cli.version(), '1.4.328')
  assert.deepEqual(calls, [import.meta.filename, process.execPath, process.execPath])
})

const missing = 'No line in MEMORY.md states that fact. Pass its words as the line has them.'
const response = (message: string, code = 'invalid_argument') =>
  JSON.stringify({ id: 'local', ok: false, error: { code, message } })

test('forget accepts only the missing-fact error, regardless of the trailing hint', async () => {
  const { cli } = fake(response(missing), response('No line in MEMORY.md states that fact. Try again.'),
    response(missing, 'permission_denied'), response('No line in MEMORY.md states that fact without a period'),
    missing, response(missing))
  await cli.forgetBotMemory('Fern', 'a fact')
  await cli.forgetBotMemory('Fern', 'a fact')
  for (let i = 0; i < 3; i++) {
    await assert.rejects(cli.forgetBotMemory('Fern', 'a fact'), { code: 'orca_cli_failed' })
  }
  await assert.rejects(cli.listBots(), { code: 'orca_cli_failed' })
})

test('nonzero forget exits preserve only the missing-fact signal and redact other stderr', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'menagerie-forget-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const windows = process.platform === 'win32'
  const file = join(dir, windows ? 'orca.cmd' : 'orca')
  const options = { timeoutMs: 5000, signal: null, onSpawn: null }
  const command = ['bot', 'memory', 'forget']
  function script(text: string, stderr = false) {
    writeFileSync(file, windows ? `@echo off\r\n${stderr ? '1>&2 ' : ''}echo ${text}\r\nexit /b 1\r\n`
      : `#!/bin/sh\necho '${text}'${stderr ? ' >&2' : ''}\nexit 1\n`, { mode: 0o700 })
  }
  script(response(missing))
  assert.equal(await runCli(file, command, options), json({}))
  await assert.rejects(runCli(file, ['bot', 'list'], options), { code: 'orca_cli_failed' })
  script('sensitive fact', true)
  await assert.rejects(runCli(file, command, options), (error: Error) => {
    assert.doesNotMatch(error.message, /sensitive fact/)
    return error instanceof MenagerieError && error.code === 'orca_cli_failed'
  })
})

test('known Orca rejections give safe guidance and unknown errors stay redacted', async () => {
  const target = 'https://example.org/?token=SECRET'
  const owner = response('Only your owner and teammates they shared you with can change "Use worker agents" and "Track tasks and questions", in Orca. SECRET')
  const ownerMessage = 'Orca only allows changing "Use worker agents" and "Track tasks and questions" directly in Bot Settings.'
  const unreachable = 'Orca could not reach that MCP tool address. Check that the server is running and the URL is right, then try again.'
  await assert.rejects(fake(owner).cli.setBotWorkChoices('Fern', { codeWork: 'workers', questions: 'chat' }),
    { code: 'orca_cli_failed', message: ownerMessage })
  for (const reason of ['Can’t reach this app', "Can't reach this app", 'toolAddress']) {
    const raw = response(reason + ' ' + target, 'runtime_error')
    await assert.rejects(fake(raw).cli.addBotTool('Fern', { name: 'water', target }),
      { code: 'orca_cli_failed', message: unreachable })
  }
  for (const [raw, message] of [
    [owner, ownerMessage],
    [response('Can’t reach this app ' + target, 'runtime_error'), unreachable],
    [response('SECRET ' + target, 'runtime_error'), 'Orca CLI failed or returned an unexpected response.']
  ]) {
    const script = `console.error('SECRET'); console.log(${JSON.stringify(raw)}); process.exitCode = 1`
    await assert.rejects(runCli(process.execPath, ['-e', script], { timeoutMs: 5000, signal: null, onSpawn: null }),
      { code: 'orca_cli_failed', message })
  }
})

test('listAvailableAgents parses orca agent models --json including error entries and falls back to null', async () => {
  const { calls, cli } = fake([
    {
      agent: 'claude',
      origin: 'probe',
      models: [
        { id: 'claude-opus-5-6', resolvedModel: 'claude-opus-5-6', label: 'Opus 5.6' },
        { id: 'claude-sonnet', resolvedModel: 'claude-sonnet-5-6', label: 'Sonnet' }
      ]
    },
    {
      agent: 'copilot',
      models: [],
      error: 'The provider did not return a model listing for this host and workspace.'
    },
    {
      agent: 'empty-agent',
      models: []
    }
  ])
  const agents = await cli.listAvailableAgents!()
  assert.deepEqual(agents, [
    {
      agent: 'claude',
      models: ['claude-opus-5-6', 'claude-sonnet', 'claude-sonnet-5-6'],
      modelsKnown: true
    },
    {
      agent: 'copilot',
      models: [],
      modelsKnown: false
    },
    {
      agent: 'empty-agent',
      models: [],
      modelsKnown: false
    }
  ])
  assert.deepEqual(calls.at(-1), ['agent', 'models', '--environment', 'local', '--json'])

  // Unsupported/failing/malformed responses degrade gracefully to null so older Orca versions work.
  for (const reply of [
    new MenagerieError('orca_cli_failed', 'unknown command'),
    'not json',
    '{"ok":false,"error":{"code":"unknown_command","message":"unsupported"}}',
    json({ notAnArray: true })
  ]) {
    assert.equal(await fake(reply).cli.listAvailableAgents!(), null)
  }

  // Cancellation still propagates rather than being swallowed.
  await assert.rejects(
    fake(new MenagerieError('cancelled', 'Cancelled.')).cli.listAvailableAgents!(),
    { code: 'cancelled' }
  )
})

test('workspaces keep their exact id and only an explicit mark makes a bot home', async () => {
  const tree = { worktreeId: 'folder:1', path: '/bots/fern', hostId: 'local', botHome: true }
  const { calls, cli } = fake({ truncated: false, worktrees: [tree, { worktreeId: 'r::/p', path: '/p', bot: 'Fern' }] },
    { worktrees: [] }, { truncated: false, worktrees: [{ path: '/p' }] })
  assert.deepEqual(await cli.listWorktrees(), { truncated: false, worktrees: [
    { id: 'folder:1', path: '/bots/fern', hostId: 'local', botHome: true },
    { id: 'r::/p', path: '/p', hostId: null, botHome: false }
  ] })
  assert.equal((await cli.listWorktrees()).truncated, true)
  await assert.rejects(cli.listWorktrees(), { code: 'orca_cli_failed' })
  assert.deepEqual(calls[1], ['worktree', 'ps', '--environment', 'local', '--json'])
})
