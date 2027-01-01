import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mockHost, mountWorker } from 'orca/testing'
import { createJournal } from './adapters/files/journal.ts'
import { createProcessRunner, type ProcessRunner } from './adapters/git/runner.ts'
import { MenagerieError, canonicalJson, type BotManifest, type JobRecord, type PlanRequest } from './core/model.ts'
import { execute } from './jobs/execute.ts'
import { prepare } from './jobs/plan.ts'
import { runtime, type Dependencies } from './jobs/runtime.ts'
import type { Reply } from './protocol.ts'
import { register } from './worker.ts'
import type { OrcaWorkerApi } from 'orca/worker'

const repoUrl = 'https://git.example.com/me/private.git'
const workspace = 'https://github.com/me/project.git'
const manifest: BotManifest = { schemaVersion: 1, slug: 'fern', name: 'Fern', purpose: 'Water plants',
  agent: 'codex', model: 'example', effort: 'high', questions: 'chat', codeWork: 'self', tools: [] }
const save: PlanRequest = { kind: 'save', projects: [], bots: [
  { slug: 'fern', orcaBotId: 'bot1', manifest, source: { kind: 'private' } }
] }
const restore: PlanRequest = { kind: 'restore', botSlugs: ['fern'], projectSlugs: [] }
const connect = { kind: 'connect' } as const

function value<T>(result: Reply<T>) {
  canonicalJson(result)
  assert.ok(result.ok, JSON.stringify(result))
  return result.value
}

async function setup(t: TestContext, previous?: JobRecord, failRecovery = false, legacyBackup = false,
  legacy: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'menagerie-worker-'))
  const userData = join(root, 'data')
  const botsRoot = join(root, 'bots')
  const folder = join(botsRoot, 'local')
  const bare = join(root, 'private.git')
  const checkout = join(root, 'project')
  const config = join(root, 'gitconfig')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'bot.json'), '{"id":"bot1"}')
  const soul = join(folder, 'SOUL.md')
  const memory = join(folder, 'MEMORY.md')
  writeFileSync(soul, 'Garden instructions.\n')
  writeFileSync(memory, '- Remember\n- Forget this\n')
  writeFileSync(config, `[user]
  name = Worker
  email = worker@example.com
[init]
  defaultBranch = main
[core]
  autocrlf = false
[url "${bare.replaceAll('\\', '/')}"]
  insteadOf = ${repoUrl}
[url "${root.replaceAll('\\', '/')}/project.git"]
  insteadOf = ${workspace}
`)
  // Windows needs its own variables. Inherited GIT_ ones could point these commands at a real repository.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
    HOME: root, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
  function git(cwd: string, ...args: string[]) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }
  git(root, 'init', '--bare', bare)
  const calls: string[][] = []
  const state = { busy: false, visibility: 'auth_required', hold: false, agent: 'codex', failSet: false,
    otto: false, forgetError: 'No line in MEMORY.md states that fact. Pass its words as the line has them.',
    savedProject: null as string | null, projectUrl: workspace, failHeartbeat: false, largestWrite: 0,
    availableAgents: null as null | { agent: string; models: { id: string; resolvedModel?: string }[]; error?: string }[] }
  const real = createProcessRunner()
  const exec: ProcessRunner['exec'] = async (request, options) => {
    if (request.command === 'gh') return { exitCode: 0, stdout: Buffer.from('https://github.com/me/project/pull/7'), stderr: '' }
    if (request.args.includes('credential.helper=')) {
      if (state.hold && options.signal && !options.signal.aborted) {
        options.onSpawn?.(12345)
        await new Promise(resolve => options.signal!.addEventListener('abort', resolve, { once: true }))
      }
      return { exitCode: state.visibility === 'public' ? 0 : 128, stdout: Buffer.alloc(0),
        stderr: state.visibility === 'auth_required' ? "fatal: could not read Username for 'https://git.example.com'" : '' }
    }
    return real.exec({ ...request, env: { ...request.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' } }, options)
  }
  const runner: ProcessRunner = { exec, async run(request, options) {
    const result = await exec(request, options)
    return { ...result, stdout: result.stdout.toString() }
  } }
  if (previous) await createJournal(userData, 'old').saveJob(previous)
  const focus = { workspaceId: 'folder:fern' as string | null, hostId: null as string | null }
  const host = mockHost({ results: {
    'workspace.readContext': () => focus.workspaceId &&
      { workspaceId: focus.workspaceId, branch: '', displayName: 'Fern', terminals: [] },
    'workspace.list': () => ({ truncated: false, workspaces: [
      { id: 'folder:fern', kind: 'folder', name: 'Fern', path: folder, branch: null, hostId: focus.hostId },
      { id: 'folder:otto', kind: 'folder', name: 'Otto', path: join(botsRoot, 'otto'), branch: null, hostId: null },
      { id: 'identity:tree', kind: 'worktree', name: 'Fern', path: checkout, branch: 'main', hostId: 'local' }
    ] })
  }, settings: { privateRepoUrl: repoUrl,
    backupParentDir: legacyBackup ? root : '', orcaCliPath: process.execPath, ...legacy },
    storage: previous ? { job: previous } : {} })
  const overrides: Record<string, string | null> = {}
  let workerOrca!: OrcaWorkerApi
  const deps: Dependencies = {
    userData, botsRoot, runner,
    async cliRunner(_file, args) {
      calls.push(args)
      const reply = (result: unknown) => JSON.stringify({ ok: true, result })
      if (args[0] === '--version') return '1.4.328'
      if (args[0] === 'status') return reply({ app: { running: true }, target: { kind: 'local' } })
      switch (args.slice(0, 2).join(' ')) {
        case 'repo list': return reply({ repos: [{ id: 'repo1', displayName: 'Project', kind: 'git',
          path: checkout, gitRemoteIdentity: { remoteUrl: state.projectUrl } }] })
        case 'bot list': return reply({ bots: [{ id: 'bot1', name: 'Fern', agent: state.agent, paused: false },
          ...(state.otto ? [{ id: 'bot2', name: 'Otto', agent: 'codex', paused: false }] : [])] })
        case 'bot tools': return reply({ own: [] })
        case 'bot chats': return reply({ chats: [{ id: 'chat', lastTurn: { state: state.busy || args.includes('Otto') ? 'running' : 'done' } }] })
        case 'worktree ps': return reply({ worktrees: [] })
        case 'bot set':
          if (state.failSet) return '{"ok":false}'
          if (args.includes('--agent')) state.agent = args[args.indexOf('--agent') + 1]
          return reply({})
        case 'bot memory':
          assert.equal(readFileSync(memory, 'utf8').includes('Forget this'), false)
          return JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: state.forgetError } })
        case 'agent models':
          if (state.availableAgents === null) throw new Error('Unexpected CLI command')
          return reply(state.availableAgents)
        default: throw new Error('Unexpected CLI command')
      }
    }
  }
  const worker = await mountWorker({ default: orca => {
    workerOrca = { ...orca,
      storage: {
      ...orca.storage,
      async get(key) {
        if (key === 'job' && failRecovery) {
          failRecovery = false
          throw new Error('Transient failure')
        }
        if (key.startsWith('host-') && state.savedProject) {
          return { localState: { schemaVersion: 1, projects: [{ slug: 'other', orcaRepoId: 'old', path: state.savedProject }],
            bots: [], lastSyncedAt: null, lastSyncedCommit: null } }
        }
        const saved = await orca.storage.get(key)
        return key === 'settings' && saved && typeof saved === 'object' ? { ...saved, ...overrides } : saved
      },
      async set(key, data) {
        state.largestWrite = Math.max(state.largestWrite, Buffer.byteLength(JSON.stringify(data)))
        if (key === 'job' && state.failHeartbeat) {
          state.failHeartbeat = false
          throw new MenagerieError('io_failed', 'Heartbeat failed.')
        }
        await orca.storage.set(key, data)
      }
    } }
    register(workerOrca, deps)
  } }, { host })
  t.after(async () => {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
    assert.deepEqual(worker.refusals, [])
  })
  const runJob = async (request: PlanRequest) => value(await worker.request('job.run', request))
  const inspect = async (request: PlanRequest) => {
    const r = await runtime(workerOrca, deps, { signal: null, onSpawn: null }, request)
    return { r, prepared: await prepare(r, request, '12345678') }
  }
  async function finish(job: JobRecord) {
    assert.equal(job.status, 'running')
    for (let i = 0; i < 1500; i++) {
      const latest = value(await worker.request('job.get', { jobId: job.id }))
      if (latest.status !== 'running' && worker.posts.some(post =>
        post.event === 'status.changed' && (post.payload as { job: JobRecord }).job.id === job.id)) return latest
      await delay(10)
    }
    assert.fail(JSON.stringify([host.data().storage.job, worker.logs]))
  }
  async function apply(request: PlanRequest, expected = 'succeeded') {
    const job = await finish(await runJob(request))
    assert.equal(job.status, expected, JSON.stringify(job))
    return job
  }
  function base(slug: string) {
    const dir = readdirSync(userData).find(name => name.startsWith('bases-'))!
    return readFileSync(join(userData, dir, slug + '.json'), 'utf8')
  }
  return { overrides, worker, host, state, focus, calls, git, root, bare, checkout, memory, soul, userData, runJob, inspect, finish, apply,
    base, folder, botsRoot }
}

test('migration preserves valid settings and reports a bad legacy folder until corrected', async t => {
  const { worker, host, root, apply } = await setup(t, undefined, false, false, { backupParentDir: 'Backups' })
  const expected = { privateRepoUrl: repoUrl, backupParentDir: null, orcaCliPath: process.execPath }
  const snapshot = value(await worker.request('status.get'))
  assert.deepEqual(snapshot.settings, expected)
  assert.deepEqual(host.data().storage.settings, expected)
  assert.deepEqual(snapshot.settingsIssues.map(issue => issue.path), ['$.backupParentDir'])
  const blocked = await apply(connect, 'failed')
  assert.equal(blocked.error?.code, 'invalid_input')
  value(await worker.request('settings.save', { ...expected, backupParentDir: root }))
  const fixed = value(await worker.request('status.get'))
  assert.deepEqual(fixed.settingsIssues, [])
  assert.deepEqual(fixed.settings, { ...expected, backupParentDir: root })
})

test('migration drops a credential-bearing URL without losing valid paths or echoing the secret', async t => {
  const { worker, host, root } = await setup(t, undefined, false, true, {
    privateRepoUrl: 'https://me:neverEchoThis@example.com/repo'
  })
  const snapshot = value(await worker.request('status.get'))
  assert.deepEqual(snapshot.settings, { privateRepoUrl: null, orcaCliPath: process.execPath, backupParentDir: root })
  assert.deepEqual(snapshot.settingsIssues.map(issue => issue.path), ['$.privateRepoUrl'])
  assert.doesNotMatch(JSON.stringify([snapshot, host.data().storage, worker.logs]), /neverEchoThis/)
})

test('migration rejects unsafe legacy paths without dropping the private repo', async t => {
  const { worker, host } = await setup(t, undefined, false, false, {
    backupParentDir: '~/../backup', orcaCliPath: '~/token=neverEchoThis'
  })
  const snapshot = value(await worker.request('status.get'))
  assert.deepEqual(snapshot.settings, { privateRepoUrl: repoUrl, orcaCliPath: null, backupParentDir: null })
  assert.deepEqual(snapshot.settingsIssues.map(issue => issue.path), ['$.backupParentDir', '$.orcaCliPath'])
  assert.doesNotMatch(JSON.stringify([snapshot, host.data().storage, worker.logs]), /neverEchoThis/)
})

test('panel settings migrate, validate without leaking credentials and reset private confirmations', async t => {
  const { worker, host, root } = await setup(t, undefined, false, true)
  const legacy = { privateRepoUrl: repoUrl, orcaCliPath: process.execPath, backupParentDir: root }
  assert.deepEqual(value(await worker.request('status.get')).settings, legacy)
  assert.deepEqual(host.data().storage.settings, legacy)
  const checks = value(await worker.request('doctor.run')).checks
  assert.ok(!checks.some(check => check.label === 'Projects folder'))
  for (const invalid of [{ privateRepoUrl: 'https://secret:neverEchoThis@example.com/repo' },
    { privateRepoUrl: 'invalid' }, { backupParentDir: '~/../backup' }, { backupParentDir: 'relative' }, { orcaCliPath: 'relative' }]) {
    const reply = await worker.request('settings.save', { ...legacy, ...invalid })
    assert.ok(!reply.ok && reply.error.code === 'invalid_input')
    assert.doesNotMatch(JSON.stringify(reply), /neverEchoThis|secret/)
    assert.deepEqual(host.data().storage.settings, legacy)
  }
  value(await worker.request('repo.confirmPrivate', { repoUrl }))
  const saved = value(await worker.request('settings.save', {
    privateRepoUrl: ' ' + workspace + ' ', orcaCliPath: ' ', backupParentDir: ' ~/backup '
  }))
  assert.deepEqual(saved, { privateRepoUrl: workspace, orcaCliPath: null, backupParentDir: '~/backup' })
  assert.deepEqual(host.data().storage.confirmedPrivate, [])
  assert.deepEqual(value(await worker.request('status.get')).settings, saved)
})

test('status, doctor, palette, visibility and exact URL confirmation fail closed', async t => {
  const { worker, host, state, apply } = await setup(t)
  const status = value(await worker.request('status.get'))
  assert.equal(status.repo, null)
  assert.equal(status.bots[0].state, 'not_saved')
  assert.deepEqual(await worker.command('status'), { ok: true, value: status })
  assert.ok(value(await worker.request('doctor.run')).checks.some(item => item.id === 'orca' && item.result === 'ok'))
  assert.ok((await worker.command('doctor') as Reply<unknown>).ok)
  assert.equal(value(await worker.request('repo.checkVisibility', { repoUrl })).visibility, 'auth_required')
  assert.equal(value(await worker.request('repo.confirmPrivate', { repoUrl })), null)
  assert.deepEqual(host.data().storage.confirmedPrivate, [repoUrl])
  for (state.visibility of ['public', 'unknown']) {
    assert.equal((await worker.request('repo.confirmPrivate', { repoUrl })).ok, false)
    const blocked = await apply(connect, 'failed')
    assert.equal(blocked.error?.code, state.visibility === 'public' ? 'repo_public' : 'repo_visibility_unknown')
  }
})

test('private save, busy refusal, write before forget, manual work choices and idempotent restore', async t => {
  const { apply, inspect, git, root, bare, state, calls, soul, memory, host } = await setup(t)
  await apply(connect)
  assert.deepEqual(host.data().storage.confirmedPrivate, [repoUrl])
  await apply(save)
  assert.equal(git(bare, 'show', 'HEAD:bots/fern/blueprint/SOUL.md'), 'Garden instructions.')
  const other = join(root, 'other')
  git(root, 'clone', repoUrl, other)
  writeFileSync(join(other, 'bots/fern/blueprint/SOUL.md'), 'Updated garden.\n')
  writeFileSync(join(other, 'bots/fern/MEMORY.md'), '- Remember\n')
  git(other, 'commit', '-am', 'Remote update')
  git(other, 'push')
  state.busy = true
  assert.equal((await apply(restore, 'failed')).error?.code, 'conflict')
  assert.equal(readFileSync(soul, 'utf8'), 'Garden instructions.\n')
  state.busy = false
  state.failSet = true
  const failedLaunch = await apply(restore, 'failed')
  assert.equal(failedLaunch.error?.code, 'orca_cli_failed')
  assert.match(failedLaunch.error!.message, /agent "codex".*model "example"/)
  // setBotLaunch runs before botFiles.write so local bot files remain byte-identical on failure.
  assert.equal(readFileSync(soul, 'utf8'), 'Garden instructions.\n')
  assert.equal(readFileSync(memory, 'utf8'), '- Remember\n- Forget this\n')
  const retry = (await inspect(restore)).prepared.plan.actions
  assert.deepEqual(retry.map(item => [item.id, item.needsUser]),
    [['configure-bot:fern', false], ['work-choices:fern', true], ['write-bot-files:fern', false]])
  assert.equal(retry[1].summary,
    'In Bot Settings for "Fern", turn off "Use worker agents" and turn off "Track tasks and questions".')
  state.failSet = false
  const restored = await apply(restore)
  assert.deepEqual(restored.outcome?.steps, [{
    botSlug: 'fern',
    summary: 'In Bot Settings for "Fern", turn off "Use worker agents" and turn off "Track tasks and questions".'
  }])
  assert.equal(readFileSync(soul, 'utf8'), 'Updated garden.\n')
  assert.equal(readFileSync(memory, 'utf8').trim(), '- Remember')
  assert.ok(calls.some(args => args.includes('--fact') && args.includes('Forget this')))
  const settings = calls.filter(args => args[1] === 'set')
  assert.equal(settings.length, 2) // Failed launch and successful retry.
  for (const args of settings) {
    assert.ok(args.includes('--model') && args.includes('--effort'))
    assert.ok(!args.includes('--questions') && !args.includes('--code-work'))
  }
  assert.match(JSON.stringify(host.data().storage), /"baseBotManifests":\{"fern"/)
  const noop = await apply(restore)
  assert.equal(noop.progress?.message, 'Everything is already up to date.')
  assert.deepEqual(noop.outcome?.changes, [])
})

test('restore remembers manual choices when Orca omits them and no launch settings change', async t => {
  const { apply, calls } = await setup(t)
  await apply(connect)
  await apply({ ...save, bots: [{ ...save.bots[0], manifest: { ...manifest, model: null, effort: null } }] })
  const first = await apply(restore)
  assert.equal(first.outcome?.steps.length, 1)
  const second = await apply(restore)
  assert.equal(second.progress?.message, 'Everything is already up to date.')
  assert.deepEqual(second.outcome?.steps, [])
  assert.equal(calls.some(args => args[0] === 'bot' && args[1] === 'set'), false)
})

test('a public repository cannot start a push', async t => {
  const { apply, state, git, bare } = await setup(t)
  await apply(connect)
  state.visibility = 'public'
  const failed = await apply(save, 'failed')
  assert.equal(failed.error?.code, 'repo_public')
  assert.equal(git(bare, 'for-each-ref'), '')
})

test('secret findings block job execution, populate outcome problems, and never leak secret text', async t => {
  const { apply, soul, git, bare, worker, host } = await setup(t)
  await apply(connect)
  const secret = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
  writeFileSync(soul, secret)
  const blocked = await apply(save, 'failed')
  assert.equal(blocked.error?.code, 'conflict')
  assert.match(blocked.error!.message, /secret_detected/)
  assert.match(blocked.error!.message, /Nothing was changed/)
  assert.ok(blocked.outcome?.problems.some(issue => issue.message.includes('secret_detected')))
  assert.equal(JSON.stringify([blocked, worker.posts, worker.logs, host.data().storage]).includes(secret), false)
  assert.equal(git(bare, 'for-each-ref'), '')
})

test('workspace PR goes through a managed clone and leaves the dirty checkout untouched', async t => {
  const { apply, git, root, checkout, bare, host, worker, base, soul } = await setup(t)
  git(root, 'init', '--bare', 'project.git')
  git(root, 'clone', workspace, checkout)
  writeFileSync(join(checkout, 'notes'), 'initial')
  git(checkout, 'add', 'notes')
  git(checkout, 'commit', '-m', 'initial')
  git(checkout, 'push', 'origin', 'main')
  writeFileSync(join(checkout, 'notes'), 'dirty')
  const before = git(checkout, 'status', '--porcelain', '-b')
  await apply(connect)
  const publish: PlanRequest = { kind: 'save', projects: [{ slug: 'project', orcaRepoId: 'repo1' }],
    bots: [{ slug: 'fern', orcaBotId: 'bot1', manifest,
      source: { kind: 'workspace', projectSlug: 'project', path: '.menagerie/bots/fern' } }] }
  const job = await apply(publish)
  assert.equal(job.publications[0].prUrl, 'https://github.com/me/project/pull/7')
  assert.equal(git(join(root, 'project.git'), 'show', job.publications[0].branch + ':.menagerie/bots/fern/SOUL.md'), 'Garden instructions.')
  assert.match(git(bare, 'show', 'HEAD:bots/fern/MEMORY.md'), /Remember/)
  assert.equal(git(checkout, 'status', '--porcelain', '-b'), before)
  assert.equal(readFileSync(join(checkout, 'notes'), 'utf8'), 'dirty')
  const storage = host.data().storage
  const saved = storage[Object.keys(storage).find(key => key.startsWith('host-'))!]
  assert.doesNotMatch(JSON.stringify(saved), /Garden instructions/)
  assert.doesNotMatch(JSON.stringify(saved), /Remember/)
  assert.match(base('fern'), /Remember/)
  assert.doesNotMatch(base('fern'), /Garden instructions/)
  const branch = job.publications[0].branch
  git(join(root, 'project.git'), 'update-ref', 'refs/heads/main', 'refs/heads/' + branch)
  writeFileSync(soul, 'Second garden instructions.\n')
  const second = await apply(publish)
  assert.match(base('fern'), /Garden instructions/)
  assert.equal(git(join(root, 'project.git'), 'show', second.publications[0].branch +
    ':.menagerie/bots/fern/SOUL.md'), 'Second garden instructions.')
  git(join(root, 'project.git'), 'update-ref', 'refs/heads/main', 'refs/heads/' + second.publications[0].branch)
  const status = value(await worker.request('status.get'))
  assert.equal(status.bots[0].state, 'in_sync')
  assert.match(base('fern'), /Second garden instructions/)
  // Independent matching edits can also establish a base, without a pending PR.
  const other = join(root, 'other')
  git(root, 'clone', workspace, other)
  writeFileSync(join(other, '.menagerie/bots/fern/SOUL.md'), 'Shared instructions.\n')
  git(other, 'commit', '-am', 'Independent edit')
  git(other, 'push')
  writeFileSync(soul, 'Shared instructions.\n')
  assert.equal(value(await worker.request('status.get')).bots[0].state, 'in_sync')
  assert.match(base('fern'), /Shared instructions/)

  // Restore from a project with a reformatted index and an unrelated source directory.
  mkdirSync(join(other, 'bots/discord/memory'), { recursive: true })
  writeFileSync(join(other, 'bots/discord/memory/store.ts'), 'export const store = {}')
  for (const name of ['README.md', 'schema.sql', 'data.json']) {
    writeFileSync(join(other, 'bots/discord/memory', name), 'Unrelated project data')
  }
  writeFileSync(join(other, '.menagerie/menagerie.json'), '{"schemaVersion":1, "kind":"menagerie-project"}\r\n')
  writeFileSync(join(other, '.menagerie/bots/fern/SOUL.md'), 'Restore this update.\n')
  git(other, 'add', '-A')
  git(other, 'commit', '-m', 'Update project')
  git(other, 'push')
  const backup = join(root, 'backup')
  git(root, 'clone', repoUrl, backup)
  writeFileSync(join(backup, '.gitignore'), 'cache/\n')
  writeFileSync(join(backup, '.gitattributes'), '*.md text eol=lf\n')
  git(backup, 'commit', '-am', 'Customize Git files')
  git(backup, 'push')
  const refreshed = value(await worker.request('status.get'))
  assert.deepEqual(refreshed.configIssues, [])
  assert.equal(refreshed.bots[0].detail, null)
  await apply(restore)
  assert.equal(readFileSync(soul, 'utf8'), 'Restore this update.\n')
  assert.equal(git(checkout, 'status', '--porcelain', '-b'), before)
})

test('job.run returns immediately, excludes a second job, journals pid and cancels', async t => {
  const { worker, state, runJob, finish, userData, host } = await setup(t)
  // Hold the anonymous read while advancing only the background heartbeat.
  let beat: () => void = () => assert.fail('No heartbeat registered')
  t.mock.method(globalThis, 'setInterval', (callback: () => void, interval: number) => {
    assert.equal(interval, 30000)
    beat = callback
    return undefined
  })
  state.hold = true
  const job = await runJob(connect)
  const journal = createJournal(userData, 'test')
  for (let i = 0; i < 100 && !(await journal.loadJob())?.childPid; i++) await delay(5)
  assert.equal((await journal.loadJob())?.childPid, 12345)
  await delay(5)
  beat()
  await delay(5)
  const heartbeat = host.data().storage.job as JobRecord
  assert.ok(heartbeat.heartbeatAt > job.heartbeatAt)
  assert.equal(heartbeat.childPid, 12345)
  assert.deepEqual(await journal.loadJob(), heartbeat)
  const second = await worker.request('job.run', connect)
  assert.ok(!second.ok && second.error.code === 'job_running')
  const busy = await worker.request('settings.save', { privateRepoUrl: null, backupParentDir: null, orcaCliPath: null })
  assert.ok(!busy.ok && busy.error.code === 'job_running')
  value(await worker.request('job.cancel', { jobId: job.id }))
  const done = await finish(job)
  assert.equal(done.status, 'cancelled')
  assert.equal(done.childPid, null)
  assert.deepEqual(host.data().storage.job, done)
  assert.deepEqual(await journal.loadJob(), done)
  assert.ok(worker.posts.some(item => item.event === 'job.changed'))
})

test('activation recovers a crashed worker in storage and on disk without killing a reused pid', async t => {
  const { worker, host, userData } = await setup(t, { schemaVersion: 1, id: 'previous', kind: 'save',
    status: 'running', workerInstanceId: 'old', startedAt: 0, heartbeatAt: 1, childPid: process.pid,
    finishedAt: null, progress: null, error: null, planDigest: null, publications: [] })
  const job = value(await worker.request('job.get', { jobId: 'previous' }))
  assert.equal(job.status, 'interrupted')
  assert.equal(job.childPid, null)
  assert.deepEqual(host.data().storage.job, job)
  assert.deepEqual(await createJournal(userData, 'test').loadJob(), job)
})

test('large skill bases stay on disk through save and restore', async t => {
  const { apply, state, folder, base, git, root } = await setup(t)
  const skill = 'Water the flowers.\n'.repeat(16000)
  mkdirSync(join(folder, 'skills'))
  writeFileSync(join(folder, 'skills/garden.md'), skill)
  await apply(connect)
  await apply(save)
  assert.equal(JSON.parse(base('fern')).skills[0].content, skill)
  const other = join(root, 'other')
  git(root, 'clone', repoUrl, other)
  writeFileSync(join(other, 'bots/fern/blueprint/skills/garden.md'), skill + 'Again.\n')
  git(other, 'commit', '-am', 'Edit skill')
  git(other, 'push')
  await apply(restore)
  assert.equal(readFileSync(join(folder, 'skills/garden.md'), 'utf8'), skill + 'Again.\n')
  assert.equal((await apply(restore)).progress?.message, 'Everything is already up to date.')
  assert.ok(state.largestWrite < 262144)
})

test('a busy second bot preserves the completed first restore and its new merge base', async t => {
  const { apply, inspect, state, git, root, botsRoot, base, soul, host } = await setup(t)
  state.otto = true
  git(root, 'init', '--bare', 'project.git')
  git(root, 'clone', workspace, 'project')
  mkdirSync(join(botsRoot, 'otto'))
  writeFileSync(join(botsRoot, 'otto/bot.json'), '{"id":"bot2"}')
  writeFileSync(join(botsRoot, 'otto/SOUL.md'), 'Original Otto.\n')
  await apply(connect)
  assert.ok(save.kind === 'save')
  await apply({ ...save, bots: [...save.bots, { slug: 'otto', orcaBotId: 'bot2', source: { kind: 'private' },
    manifest: { ...manifest, slug: 'otto', name: 'Otto' } }] })
  const other = join(root, 'other')
  git(root, 'clone', repoUrl, other)
  for (const slug of ['fern', 'otto']) writeFileSync(join(other, 'bots', slug, 'blueprint/SOUL.md'), 'Updated.\n')
  mkdirSync(join(other, 'projects'))
  writeFileSync(join(other, 'projects/project.json'), JSON.stringify({ schemaVersion: 1, slug: 'project',
    name: 'Project', directory: 'project', repoUrl: workspace, baseRef: null }))
  git(other, 'add', 'projects')
  git(other, 'commit', '-am', 'Edit both')
  git(other, 'push')
  const job = await apply({ kind: 'restore', botSlugs: ['fern', 'otto'], projectSlugs: ['project'] }, 'failed')
  assert.equal(job.error?.code, 'conflict')
  assert.match(JSON.stringify(host.data().storage), /"orcaRepoId":"repo1"/)
  assert.equal(JSON.parse(base('fern')).soul, 'Updated.\n')
  assert.equal(JSON.parse(base('otto')).soul, 'Original Otto.\n')
  assert.match(JSON.stringify(host.data().storage), /"baseBotManifests":\{"fern"/)
  writeFileSync(soul, 'Local edit.\n')
  assert.deepEqual((await inspect(save)).prepared.plan.conflicts, [])
  assert.deepEqual((await inspect(restore)).prepared.plan.actions, [])
})

for (const absent of [true, false]) {
  test('forget after file replacement ' + (absent ? 'accepts a missing fact' : 'propagates other errors'), async t => {
    const { apply, state, git, root, calls, memory } = await setup(t)
    await apply(connect)
    await apply(save)
    const other = join(root, 'other')
    git(root, 'clone', repoUrl, other)
    writeFileSync(join(other, 'bots/fern/MEMORY.md'), '- Remember\n')
    git(other, 'commit', '-am', 'Forget')
    git(other, 'push')
    if (!absent) state.forgetError = 'Access denied'
    const job = await apply(restore, absent ? 'succeeded' : 'failed')
    assert.equal(readFileSync(memory, 'utf8').trim(), '- Remember')
    assert.ok(calls.some(args => args.includes('Forget this')))
    if (!absent) assert.equal(job.error?.code, 'orca_cli_failed')
  })
}

test('a failed activation recovery can be retried on the next status request', async t => {
  const { worker } = await setup(t, undefined, true)
  for (let i = 0; i < 100 && !worker.logs.length; i++) await delay(5)
  assert.ok(worker.logs.length)
  assert.equal(value(await worker.request('status.get')).job, null)
})

test('a heartbeat failure aborts work with the original storage error', async t => {
  const { runJob, finish, state, userData } = await setup(t)
  let beat: () => void = () => assert.fail('Missing heartbeat')
  t.mock.method(globalThis, 'setInterval', (callback: () => void) => { beat = callback })
  state.hold = true
  const job = await runJob(connect)
  const journal = createJournal(userData, 'test')
  for (let i = 0; i < 100 && !(await journal.loadJob())?.childPid; i++) await delay(5)
  state.failHeartbeat = true
  beat()
  const done = await finish(job)
  assert.equal(done.status, 'failed')
  assert.equal(done.error?.code, 'io_failed')
  assert.equal(done.error.message, 'Heartbeat failed.')
})

test('a backup folder cannot overlap projects, registered checkouts or app data', async t => {
  const { overrides, worker, inspect, root, checkout, userData, state } = await setup(t)
  for (const parent of [root, checkout, userData]) {
    const path = join(parent, 'private')
    overrides.backupParentDir = parent
    state.savedProject = parent === root ? path : null
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'mine'), 'untouched')
    const status = value(await worker.request('status.get'))
    assert.equal(status.backupFolder?.state, 'conflict')
    assert.match(status.backupFolder!.detail, /project|data/i)
    const check = value(await worker.request('doctor.run')).checks.find(c => c.label === 'Backup folder')
    assert.equal(check?.result, 'warning')
    assert.equal(check?.detail, status.backupFolder?.detail)
    const { plan } = (await inspect(connect)).prepared
    assert.ok(plan.warnings.includes(status.backupFolder!.detail))
    assert.deepEqual(plan.actions.map(action => action.kind), ['connect-repo'])
    assert.deepEqual(readdirSync(path), ['mine'])
    assert.equal(readFileSync(join(path, 'mine'), 'utf8'), 'untouched')
  }
})

test('direct import rejects an invalid CLI path and unregistered sources', async t => {
  const { overrides, apply } = await setup(t)
  const request = { kind: 'import-blueprint' as const, botSlug: 'fern', repoUrl, baseRef: 'main' }
  Object.assign(overrides, { privateRepoUrl: null, orcaCliPath: 'relative' })
  const invalid = await apply(request, 'failed')
  assert.equal(invalid.error?.code, 'invalid_input')
  overrides.orcaCliPath = process.execPath
  const missing = await apply(request, 'failed')
  assert.equal(missing.error?.code, 'conflict')
})

test('doctor reports installed agents and restore blocks missing agents or models', async t => {
  const { apply, worker, state } = await setup(t)
  await apply(connect)
  await apply(save)
  state.availableAgents = [
    { agent: 'claude', models: [{ id: 'claude-opus-5-6', resolvedModel: 'claude-opus-5-6' }] },
    { agent: 'copilot', models: [], error: 'Model list unavailable' }
  ]
  const checks = value(await worker.request('doctor.run')).checks
  const agentsCheck = checks.find(check => check.id === 'agents')
  assert.ok(agentsCheck)
  assert.equal(agentsCheck.label, 'Installed agents')
  assert.equal(agentsCheck.result, 'ok')
  assert.equal(agentsCheck.detail, 'claude, copilot')

  // Restore blocks missing agent ("codex" not in availableAgents).
  const missingAgent = await apply(restore, 'failed')
  assert.equal(missingAgent.error?.code, 'conflict')
  assert.ok(missingAgent.outcome?.problems.some(c => /Agent "codex"/.test(c.message)))

  // Adding codex with different models blocks unavailable model ("example").
  state.availableAgents.push({ agent: 'codex', models: [{ id: 'gpt-5-codex' }] })
  const missingModel = await apply(restore, 'failed')
  assert.equal(missingModel.error?.code, 'conflict')
  assert.ok(missingModel.outcome?.problems.some(c => /Model "example".*agent "codex"/.test(c.message)))

  // Adding the expected model unblocks restore.
  state.availableAgents[2].models.push({ id: 'example' })
  await apply(restore)
})

test('status exposes localBots and localProjects without privateRepoUrl and publish-blueprint validates CLI path', async t => {
  const { overrides, worker, apply, git, root, checkout } = await setup(t)
  git(root, 'init', '--bare', 'project.git')
  git(root, 'clone', workspace, checkout)
  writeFileSync(join(checkout, 'notes'), 'initial')
  git(checkout, 'add', 'notes')
  git(checkout, 'commit', '-m', 'initial')
  git(checkout, 'push', 'origin', 'main')

  Object.assign(overrides, { privateRepoUrl: null })
  const snapshot = value(await worker.request('status.get'))
  assert.equal(snapshot.repo, null)
  assert.deepEqual(snapshot.localBots, [{ orcaBotId: 'bot1', name: 'Fern', agent: 'codex', suggestedSlug: 'fern' }])
  assert.deepEqual(snapshot.localProjects, [{
    orcaRepoId: 'repo1', name: 'Project', path: checkout, repoUrl: workspace, baseRef: 'main'
  }])

  overrides.orcaCliPath = 'relative'
  const invalid = await apply({
    kind: 'publish-blueprint',
    projectRepoUrl: workspace,
    baseRef: 'main',
    botSlug: 'fern',
    bot: { orcaBotId: 'bot1', manifest: { ...manifest, purpose: null }, replaceSettings: false }
  }, 'failed')
  assert.equal(invalid.error?.code, 'invalid_input')
})

test('publishing from a stale checkout keeps the model, effort and tools already on the remote branch', async t => {
  const { apply, inspect, overrides, worker, git, root, checkout } = await setup(t)
  git(root, 'init', '--bare', 'project.git')
  git(root, 'clone', workspace, checkout)
  writeFileSync(join(checkout, 'notes'), 'initial')
  git(checkout, 'add', 'notes')
  git(checkout, 'commit', '-m', 'initial')
  git(checkout, 'push', 'origin', 'main')

  // Someone else shares Fern with their own settings. The local checkout never fetches it.
  const shared: BotManifest = { ...manifest, tools: [{ kind: 'url', name: 'almanac', url: 'https://mcp.example.com/almanac' }] }
  const other = join(root, 'other')
  git(root, 'clone', workspace, other)
  mkdirSync(join(other, '.menagerie/bots/fern'), { recursive: true })
  writeFileSync(join(other, '.menagerie/bots/fern/bot.json'), JSON.stringify(shared))
  writeFileSync(join(other, '.menagerie/bots/fern/SOUL.md'), 'Garden instructions.\n')
  git(other, 'add', '--all')
  git(other, 'commit', '-m', 'Share Fern')
  git(other, 'push', 'origin', 'main')

  Object.assign(overrides, { privateRepoUrl: null })
  assert.deepEqual(value(await worker.request('status.get')).projectBlueprints, [])
  const defaults = { ...manifest, purpose: null, model: null, effort: null, questions: null, codeWork: null, tools: [] }
  const publish = (replaceSettings: boolean): PlanRequest => ({ kind: 'publish-blueprint', projectRepoUrl: workspace,
    baseRef: 'main', botSlug: 'fern', bot: { orcaBotId: 'bot1', manifest: defaults, replaceSettings } })
  const published = (branch: string) =>
    JSON.parse(git(join(root, 'project.git'), 'show', branch + ':.menagerie/bots/fern/bot.json'))

  const marker = '.menagerie/menagerie.json'
  const initial = git(other, 'rev-parse', 'HEAD')
  const repair = (await inspect(publish(false))).prepared
  assert.deepEqual(repair.plan.actions.map(action => action.paths), [[marker]])
  assert.match(repair.plan.actions[0].summary, /project index/)
  assert.doesNotMatch(repair.plan.warnings.join(' '), /update it|will be replaced/)
  assert.equal(git(join(root, 'project.git'), 'branch', '--format=%(refname:short)'), 'main')
  const repaired = await apply(publish(false))
  git(other, 'fetch', 'origin', repaired.publications[0].branch)
  assert.equal(git(other, 'diff', '--name-only', initial, 'FETCH_HEAD'), marker)
  assert.deepEqual(JSON.parse(git(other, 'show', 'FETCH_HEAD:' + marker)), { schemaVersion: 1, kind: 'menagerie-project' })
  git(other, 'merge', '--ff-only', 'FETCH_HEAD')
  git(other, 'push', 'origin', 'main')
  const same = await apply(publish(false))
  assert.equal(same.progress?.message, 'The project already has this version of the bot. There is nothing to publish.')
  assert.deepEqual(same.publications, [])
  mkdirSync(join(root, 'bots/local/skills/watering'), { recursive: true })
  writeFileSync(join(root, 'bots/local/skills/watering/SKILL.md'), 'Water the driest plant first.\n')
  const kept = await apply(publish(false))
  assert.deepEqual(published(kept.publications[0].branch), shared)
  const replaced = await apply(publish(true))
  assert.deepEqual(published(replaced.publications[0].branch), { ...defaults, purpose: manifest.purpose })
})

test('setBotLaunch failure redacts secret-shaped model values in JobRecord and logs', async t => {
  const { apply, git, root, state, worker, host } = await setup(t)
  await apply(connect)
  await apply(save)
  const secretModel = ['sk', 'ant', 'api03-1234567890abcdefghij'].join('-')
  const other = join(root, 'other')
  git(root, 'clone', repoUrl, other)
  writeFileSync(
    join(other, 'bots/fern/blueprint/bot.json'),
    JSON.stringify({ ...manifest, model: secretModel })
  )
  git(other, 'commit', '-am', 'Secret-like model')
  git(other, 'push')

  state.failSet = true
  const failed = await apply(restore, 'failed')
  assert.equal(failed.error?.code, 'orca_cli_failed')
  assert.match(failed.error!.message, /model "\[redacted\]"/)
  const serialized = JSON.stringify([failed, worker.posts, worker.logs, host.data().storage])
  assert.equal(serialized.includes(secretModel), false)
})

test('blocked job after a merged workspace PR does not prematurely persist an adopted base', async t => {
  const { apply, git, root, checkout, base, soul, host } = await setup(t)
  git(root, 'init', '--bare', 'project.git')
  git(root, 'clone', workspace, checkout)
  writeFileSync(join(checkout, 'notes'), 'initial')
  git(checkout, 'add', 'notes')
  git(checkout, 'commit', '-m', 'initial')
  git(checkout, 'push', 'origin', 'main')
  await apply(connect)
  const publish: PlanRequest = {
    kind: 'save',
    projects: [{ slug: 'project', orcaRepoId: 'repo1' }],
    bots: [{ slug: 'fern', orcaBotId: 'bot1', manifest,
      source: { kind: 'workspace', projectSlug: 'project', path: '.menagerie/bots/fern' } }]
  }
  const job = await apply(publish)
  const beforeBase = base('fern')
  const hostKey = Object.keys(host.data().storage).find(key => key.startsWith('host-'))!
  const beforePending = JSON.stringify((host.data().storage[hostKey] as { pendingBlueprints: unknown }).pendingBlueprints)

  // Merge PR on remote, then put a secret in local SOUL.md so save is blocked!
  git(join(root, 'project.git'), 'update-ref', 'refs/heads/main', 'refs/heads/' + job.publications[0].branch)
  const secret = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
  writeFileSync(soul, secret + '\n')
  const blocked = await apply(publish, 'failed')
  assert.ok(blocked.outcome?.problems.some(c => c.message.includes('secret_detected')))
  // Base on disk and pendingBlueprints in storage MUST remain unchanged by the blocked save!
  assert.equal(base('fern'), beforeBase)
  assert.equal(
    JSON.stringify((host.data().storage[hostKey] as { pendingBlueprints: unknown }).pendingBlueprints),
    beforePending
  )
})

test('file-only restore succeeds when availableAgents is empty', async t => {
  const { apply, git, root, state, soul } = await setup(t)
  await apply(connect)
  await apply({
    ...save,
    bots: [{
      slug: 'fern',
      orcaBotId: 'bot1',
      source: { kind: 'private' },
      manifest: { ...manifest, model: null, effort: null }
    }]
  })
  const other = join(root, 'other')
  git(root, 'clone', repoUrl, other)
  writeFileSync(join(other, 'bots/fern/blueprint/SOUL.md'), 'Updated file-only soul.\n')
  git(other, 'commit', '-am', 'File-only update')
  git(other, 'push')

  state.availableAgents = []
  await apply(restore)
  assert.equal(readFileSync(soul, 'utf8'), 'Updated file-only soul.\n')
})

test('refresh after committed deletion waits for Save to recreate the index', async t => {
  const { apply, git, root, bare, worker } = await setup(t)
  await apply(connect)
  await apply(save)
  const dir = join(root, 'trial')
  git(root, 'clone', repoUrl, dir)
  git(dir, 'rm', '-r', 'bots', 'menagerie.json')
  git(dir, 'commit', '-m', 'Delete trial data')
  git(dir, 'push', 'origin', 'main')
  const deleted = git(dir, 'rev-parse', 'HEAD')
  assert.deepEqual(value(await worker.request('status.get')).configIssues, [])
  assert.equal(git(bare, 'rev-parse', 'main'), deleted)
  await apply(save)
  assert.deepEqual(JSON.parse(git(bare, 'show', 'main:menagerie.json')), { schemaVersion: 1, kind: 'menagerie' })
  assert.equal((await apply(save)).progress?.message, 'Everything is already up to date.')
})

test('cannot share a blueprint to the configured private remote under an alias', async t => {
  const { apply } = await setup(t)
  const result = await apply({ kind: 'publish-blueprint', projectRepoUrl: repoUrl.replace('.git', ''),
    baseRef: 'main', botSlug: 'fern', bot: { orcaBotId: 'bot1', manifest, replaceSettings: false } }, 'failed')
  assert.equal(result.error?.code, 'conflict')
})

test('committed empty backup save writes every planned file cleanly', async t => {
  const { git, root, bare, apply, inspect } = await setup(t)
  git(root, 'clone', repoUrl, 'empty')
  const dir = join(root, 'empty')
  git(dir, 'commit', '--allow-empty', '-m', 'Empty')
  git(dir, 'push', 'origin', 'main')
  const empty = git(dir, 'rev-parse', 'HEAD')
  await apply(connect)
  const paths = (await inspect(save)).prepared.plan.actions.find(action => action.kind === 'write-config')!.paths
  assert.equal(git(bare, 'rev-parse', 'main'), empty)
  await apply(save)
  assert.deepEqual([...paths].sort(), git(bare, 'diff', '--name-only', empty, 'main').split('\n'))
})

const scoped = (request: PlanRequest, orcaBotId = 'bot1', workspaceId = 'folder:fern') => ({ workspaceId, orcaBotId, request })
const publish: PlanRequest = { kind: 'publish-blueprint', projectRepoUrl: workspace, baseRef: 'main', botSlug: 'fern',
  bot: { orcaBotId: 'bot1', manifest, replaceSettings: false } }

test('bot.current names the focused bot without touching Git', async t => {
  const { worker, focus, userData } = await setup(t)
  const current = async (workspaceId?: string | null) => value(await worker.request('bot.current', { workspaceId: workspaceId ?? null }))
  const expected = { kind: 'bot', workspaceId: 'folder:fern',
    bot: { orcaBotId: 'bot1', name: 'Fern', agent: 'codex', suggestedSlug: 'fern' } }
  assert.deepEqual(await current(), expected)
  focus.hostId = 'local'
  assert.deepEqual(await current('folder:fern'), expected)
  assert.deepEqual(await current('folder:otto'), { kind: 'unavailable', workspaceId: 'folder:fern', reason: 'mismatch' })
  focus.workspaceId = 'identity:tree'
  assert.deepEqual(await current(), { kind: 'not_bot', workspaceId: 'identity:tree', reason: 'not_bot_workspace' })
  focus.workspaceId = null
  assert.deepEqual(await current(), { kind: 'not_bot', workspaceId: null, reason: 'no_workspace' })
  assert.deepEqual(readdirSync(userData), [])
})

test('a single-bot job refuses any other bot, project, request or workspace', async t => {
  const { worker, focus, apply, finish, state, botsRoot } = await setup(t)
  state.otto = true
  mkdirSync(join(botsRoot, 'otto'))
  writeFileSync(join(botsRoot, 'otto', 'bot.json'), '{"id":"bot2"}')
  await apply(connect)
  const otto = { slug: 'otto', orcaBotId: 'bot2', manifest: { ...manifest, slug: 'otto', name: 'Otto' }, source: { kind: 'private' } } as const
  await apply({ ...save, bots: [...save.bots, otto] })
  const refusedSync = async (input: ReturnType<typeof scoped>, code: string) => {
    const result = await worker.request('job.runForBot', input)
    assert.ok(!result.ok && result.error.code === code, JSON.stringify([input, result]))
  }
  for (const request of [
    { ...save, bots: [otto] }, { ...save, bots: [...save.bots, otto] }, { ...save, bots: [] },
    { ...save, projects: [{ orcaRepoId: 'repo1', slug: 'project' }] },
    { ...restore, botSlugs: ['fern', 'otto'] }, { ...restore, botSlugs: [] }, { ...restore, projectSlugs: ['project'] },
    { ...publish, bot: { ...publish.bot, orcaBotId: 'bot2' } },
    connect, { kind: 'import-blueprint', repoUrl: workspace, baseRef: 'main', botSlug: 'fern' }
  ] as PlanRequest[]) await refusedSync(scoped(request), 'invalid_input')
  await refusedSync(scoped(save, 'bot1', 'folder:otto'), 'conflict')
  await refusedSync(scoped({ ...save, bots: [otto] }, 'bot2'), 'conflict')
  for (const workspaceId of ['folder:otto', 'identity:tree', null]) {
    focus.workspaceId = workspaceId
    await refusedSync(scoped(save), 'conflict')
  }
  focus.workspaceId = 'folder:fern'
  for (const wrongRestore of [{ ...restore, botSlugs: ['otto'] }, { ...restore, botSlugs: ['missing'] }]) {
    const started = value(await worker.request('job.runForBot', scoped(wrongRestore)))
    const failed = await finish(started)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error?.code, 'conflict')
  }
  const okJob = await finish(value(await worker.request('job.runForBot', scoped(restore))))
  assert.equal(okJob.status, 'succeeded')
})

test('changing bots before job.runForBot blocks the start and writes nothing', async t => {
  const { worker, focus, apply, git, bare, host, finish } = await setup(t)
  await apply(connect)
  for (const workspaceId of ['folder:otto', 'identity:tree', null]) {
    focus.workspaceId = workspaceId
    const before = JSON.stringify(host.data())
    const result = await worker.request('job.runForBot', scoped(save))
    assert.ok(!result.ok && result.error.code === 'conflict')
    assert.match(result.error.message, /^Selected bot changed/)
    assert.equal(JSON.stringify(host.data()), before)
    assert.equal(git(bare, 'for-each-ref'), '')
  }
  focus.workspaceId = 'folder:fern'
  const job = await finish(value(await worker.request('job.runForBot', scoped(save))))
  assert.equal(job.status, 'succeeded')
  assert.equal(job.outcome?.subject, 'Fern')
})

test('changing bots after the start does not redirect or stop the job', async t => {
  const { worker, focus, apply, state, git, bare, finish } = await setup(t)
  await apply(connect)
  const started = value(await worker.request('job.runForBot', scoped(save)))
  focus.workspaceId = 'folder:otto'
  state.otto = true
  assert.equal((await finish(started)).status, 'succeeded')
  assert.deepEqual(git(bare, 'ls-tree', '--name-only', 'main:bots').split('\n'), ['fern'])
})

test('the private repository is never offered as a project, under any address', async t => {
  const { worker, apply, state, overrides } = await setup(t)
  for (const url of [repoUrl, repoUrl.replace('.git', ''), 'git@git.example.com:me/private.git']) {
    state.projectUrl = url
    const snapshot = value(await worker.request('status.get'))
    assert.deepEqual([snapshot.localProjects, snapshot.projects, snapshot.projectBlueprints], [[], [], []])
    for (const request of [
      { ...publish, projectRepoUrl: url }, { kind: 'import-blueprint', repoUrl: url, baseRef: 'main', botSlug: 'fern' }
    ] as PlanRequest[]) {
      const result = await apply(request, 'failed')
      assert.equal(result.error?.code, 'conflict')
      assert.match(result.error!.message, /separate from your private backup/)
    }
  }
  Object.assign(overrides, { privateRepoUrl: null })
  assert.equal(value(await worker.request('status.get')).localProjects?.length, 1)
})

test('execute refuses directly if called with unresolved conflicts', async t => {
  const { apply, inspect, soul } = await setup(t)
  await apply(connect)
  const secret = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
  writeFileSync(soul, secret)
  const { r, prepared } = await inspect(save)
  assert.ok(prepared.plan.conflicts.length > 0)
  await assert.rejects(
    execute(r, prepared, async () => {}),
    (error: unknown) => error instanceof MenagerieError && error.code === 'conflict'
  )
})

test('zero-action job succeeds with up-to-date message and leaves merge bases and files byte-identical', async t => {
  const { apply, base, soul, memory } = await setup(t)
  await apply(connect)
  await apply(save)
  const beforeBase = base('fern')
  const beforeSoul = readFileSync(soul, 'utf8')
  const beforeMemory = readFileSync(memory, 'utf8')
  const noop = await apply(save)
  assert.equal(noop.progress?.message, 'Everything is already up to date.')
  assert.deepEqual(noop.outcome?.changes, [])
  assert.deepEqual(noop.outcome?.problems, [])
  assert.equal(base('fern'), beforeBase)
  assert.equal(readFileSync(soul, 'utf8'), beforeSoul)
  assert.equal(readFileSync(memory, 'utf8'), beforeMemory)
})

test('job.outcome redacts scanText tokens in blueprint tool warnings and never persists them', async t => {
  const { overrides, apply, worker, host, git, root, checkout } = await setup(t)
  const npmToken = ['npm', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
  git(root, 'init', '--bare', 'project.git')
  git(root, 'clone', workspace, checkout)
  mkdirSync(join(checkout, '.menagerie/bots/fern'), { recursive: true })
  writeFileSync(join(checkout, '.menagerie/bots/fern/bot.json'), JSON.stringify({
    ...manifest, model: null, effort: null,
    tools: [{ kind: 'command', name: 'pkg', command: `npx pkg ${npmToken}` }]
  }))
  writeFileSync(join(checkout, '.menagerie/bots/fern/SOUL.md'), 'Garden instructions.\n')
  git(checkout, 'add', '--all')
  git(checkout, 'commit', '-m', 'Add blueprint with npm token tool')
  git(checkout, 'push', 'origin', 'main')

  Object.assign(overrides, { privateRepoUrl: null })
  const job = await apply({ kind: 'import-blueprint', repoUrl: workspace, baseRef: 'main', botSlug: 'fern' })
  assert.ok(job.outcome?.warnings.includes('Sensitive details hidden.'), JSON.stringify(job.outcome))
  const serialized = JSON.stringify([job, worker.posts, worker.logs, host.data().storage.job])
  assert.equal(serialized.includes(npmToken), false)
})

test('job.outcome truncates surrogate pairs at the 500-char boundary cleanly for parseJob', async t => {
  const { overrides, apply, git, root, checkout } = await setup(t)
  // Warning prefix before command is 84 chars ("This bot blueprint configures MCP tool(s) from the project repository: pkg (command: ").
  // 414 ASCII + 2-unit emoji places the high surrogate at index 498 (cut boundary 499).
  const longCmd = 'a'.repeat(414) + '🌿' + 'tail'
  git(root, 'init', '--bare', 'project.git')
  git(root, 'clone', workspace, checkout)
  mkdirSync(join(checkout, '.menagerie/bots/fern'), { recursive: true })
  writeFileSync(join(checkout, '.menagerie/bots/fern/bot.json'), JSON.stringify({
    ...manifest, model: null, effort: null,
    tools: [{ kind: 'command', name: 'pkg', command: longCmd }]
  }))
  writeFileSync(join(checkout, '.menagerie/bots/fern/SOUL.md'), 'Garden instructions.\n')
  git(checkout, 'add', '--all')
  git(checkout, 'commit', '-m', 'Add blueprint with long unicode tool command')
  git(checkout, 'push', 'origin', 'main')

  Object.assign(overrides, { privateRepoUrl: null })
  const job = await apply({ kind: 'import-blueprint', repoUrl: workspace, baseRef: 'main', botSlug: 'fern' })
  const toolWarning = job.outcome?.warnings.find(item => item.includes('MCP tool(s)'))
  assert.ok(toolWarning, JSON.stringify(job.outcome))
  assert.ok(toolWarning.length <= 500)
  assert.ok(toolWarning.endsWith('…'))
  assert.equal(/\p{Surrogate}/u.test(toolWarning), false)
})

test('private overwrite still checks the destination, visibility and secrets before publishing', async t => {
  const { apply, worker, state, soul, git, bare } = await setup(t)
  await apply(connect)
  await apply(save)
  const before = git(bare, 'rev-parse', 'main')
  assert.ok(save.kind === 'save')
  const bot = { ...save.bots[0], overwrite: true, manifest: null }
  const overwrite = { ...save, bots: [bot] }
  const invalid = await worker.request('job.run', { ...save, bots: [{ ...bot,
    source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/fern' } }] })
  assert.ok(!invalid.ok && invalid.error.code === 'invalid_input')
  writeFileSync(soul, 'New local instructions.\n')
  for (state.visibility of ['public', 'unknown']) {
    const failed = await apply(overwrite, 'failed')
    assert.equal(failed.error?.code, state.visibility === 'public' ? 'repo_public' : 'repo_visibility_unknown')
  }
  state.visibility = 'auth_required'
  writeFileSync(soul, ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_'))
  const blocked = await apply(overwrite, 'failed')
  assert.ok(blocked.outcome?.problems.some(issue => issue.message.includes('secret_detected')))
  assert.equal(git(bare, 'rev-parse', 'main'), before)
})

test('an identical overwrite adopts the current merge base without pushing a commit', async t => {
  const { apply, root, git, soul, bare, base } = await setup(t)
  await apply(connect)
  await apply(save)
  git(root, 'clone', repoUrl, 'other')
  const other = join(root, 'other')
  const same = 'Independently updated.\n'
  writeFileSync(join(other, 'bots/fern/blueprint/SOUL.md'), same)
  git(other, 'commit', '-am', 'Edit elsewhere')
  git(other, 'push')
  const before = git(bare, 'rev-parse', 'main')
  writeFileSync(soul, same)
  assert.ok(save.kind === 'save')
  const overwrite = { ...save, bots: [{ ...save.bots[0], overwrite: true, manifest: null }] }
  await apply(overwrite)
  assert.equal(git(bare, 'rev-parse', 'main'), before)
  assert.equal(JSON.parse(base('fern')).soul, same)
  writeFileSync(soul, 'Next edit.\n')
  await apply(save)
  assert.equal(git(bare, 'show', 'main:bots/fern/blueprint/SOUL.md'), 'Next edit.')
})

test('overwrite refuses to publish incidental formatting changes to another project', async t => {
  const { apply, root, git, soul, bare } = await setup(t)
  await apply(connect)
  await apply(save)
  git(root, 'clone', repoUrl, 'other')
  const other = join(root, 'other')
  mkdirSync(join(other, 'projects'))
  writeFileSync(join(other, 'projects/project.json'), JSON.stringify({ schemaVersion: 1, slug: 'project',
    name: 'Project', directory: 'project', repoUrl: workspace, baseRef: null }, null, 4))
  git(other, 'add', 'projects')
  git(other, 'commit', '-m', 'Add hand-formatted project')
  git(other, 'push')
  const before = git(bare, 'rev-parse', 'main')
  writeFileSync(soul, 'New instructions.\n')
  assert.ok(save.kind === 'save')
  const failed = await apply({ ...save, bots: [{ ...save.bots[0], overwrite: true }] }, 'failed')
  assert.match(failed.error!.message, /another bot or project/)
  assert.equal(git(bare, 'rev-parse', 'main'), before)
})

test('restore overwrite needs the focused bot, an idle bot and unchanged files', async t => {
  const { apply, worker, inspect, finish, state, focus, soul, memory, calls, userData } = await setup(t)
  await apply(connect)
  writeFileSync(memory, '- Remember\n')
  await apply(save)
  const overwrite: PlanRequest = { kind: 'restore', botSlugs: ['fern'], projectSlugs: [], overwrite: true }
  const local = 'My own instructions.\n'
  writeFileSync(soul, local)
  writeFileSync(memory, '# Memory\n\n- Remember\n- Local only\n')
  const untouched = () => {
    assert.equal(readFileSync(soul, 'utf8'), local)
    assert.equal(readdirSync(userData).includes('backups'), false)
  }

  const refuse = async (event: 'job.run' | 'job.runForBot', input: unknown, code: string) => {
    const result = await worker.request(event, input as never) as Reply<JobRecord>
    assert.ok(!result.ok && result.error.code === code, JSON.stringify([input, result]))
    untouched()
  }
  await refuse('job.run', overwrite, 'invalid_input')
  for (const extra of [{ botSlugs: ['fern', 'otto'] }, { projectSlugs: ['project'] }, { cloneRoot: '~/Code' }]) {
    const request = { ...overwrite, ...extra } as PlanRequest
    await refuse('job.run', request, 'invalid_input')
    await refuse('job.runForBot', scoped(request), 'invalid_input')
  }
  focus.workspaceId = 'folder:otto'
  await refuse('job.runForBot', scoped(overwrite), 'conflict')
  focus.workspaceId = 'folder:fern'

  state.busy = true
  const busy = await finish(value(await worker.request('job.runForBot', scoped(overwrite))))
  assert.match(busy.error!.message, /until the bot is idle/)
  untouched()
  state.busy = false

  const stale = await inspect(overwrite)
  writeFileSync(memory, '- Written by the bot meanwhile\n')
  await assert.rejects(execute(stale.r, stale.prepared, async () => {}), { code: 'conflict' })
  untouched()
  assert.equal(readFileSync(memory, 'utf8'), '- Written by the bot meanwhile\n')

  writeFileSync(memory, '# Memory\n\n- Remember\n- Local only\n')
  const job = await finish(value(await worker.request('job.runForBot', scoped(overwrite))))
  assert.equal(job.status, 'succeeded', JSON.stringify(job))
  assert.equal(job.outcome?.subject, 'Fern')
  assert.match(job.outcome!.warnings.join(' '), /Replacing.*fern/)
  assert.equal(readFileSync(soul, 'utf8'), 'Garden instructions.\n')
  assert.equal(readFileSync(memory, 'utf8'), '- Remember\n')
  assert.deepEqual(calls.filter(args => args[2] === 'forget').map(args => args[args.indexOf('--fact') + 1]), ['Local only'])
  const [backup] = readdirSync(join(userData, 'backups'))
  assert.equal(readFileSync(join(userData, 'backups', backup, 'SOUL.md'), 'utf8'), local)
  assert.match(readFileSync(join(userData, 'backups', backup, 'MEMORY.md'), 'utf8'), /Local only/)
})
