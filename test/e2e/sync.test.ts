// Whole-plugin tests: two computers, each with its own worker, bot files and projects folder, share
// Git repositories on this disk. Only the Orca CLI, `gh` and the anonymous privacy check are fakes.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { mockHost, mountWorker } from 'orca/testing'
import { createProcessRunner, type ExecRequest, type ProcessRunner } from '../../src/adapters/git/runner.ts'
import { parseBotManifest, type BotManifestDraft, type BotManifest, type JobRecord, type PlanRequest } from '../../src/core/model.ts'
import { prepare } from '../../src/jobs/plan.ts'
import { runtime } from '../../src/jobs/runtime.ts'
import type { Reply } from '../../src/protocol.ts'
import activate, { register } from '../../src/worker.ts'
import type { OrcaWorkerApi } from 'orca/worker'

const REPOSITORY = fileURLToPath(new URL('../../', import.meta.url))
const PRIVATE = 'https://git.example.com/me/private.git'
const TEAPOT = 'https://github.com/acme/teapot.git'
const GARDEN = 'https://git.example.com/acme/moon-garden.git'
// Orca's own words for a fact that is not in the file any more.
const FORGOTTEN = 'No line in MEMORY.md states that fact. Pass its words as the line has them.'
const PURPOSE = 'Waters the imaginary plants.'
const SOUL = 'Waters the imaginary plants.\n\nAlways check the soil first.\n'
const MEMORY = '- The cactus likes sun\n- The orchid likes shade\n'
const CONNECT: PlanRequest = { kind: 'connect' }
const RESTORE: PlanRequest = { kind: 'restore', botSlugs: ['fern'], projectSlugs: [] }

const manifest: BotManifest = {
  schemaVersion: 1, slug: 'fern', name: 'Fern', purpose: PURPOSE, agent: 'claude', model: 'example-model-1',
  effort: 'high', codeWork: 'workers', questions: 'needs-you',
  tools: [{ kind: 'command', name: 'watering-can', command: 'npx -y @example/watering-can' }]
}
const saveBot = (bot: BotManifestDraft | null = manifest): PlanRequest => ({
  kind: 'save', projects: [], bots: [{ slug: 'fern', orcaBotId: 'fern-id', manifest: bot, source: { kind: 'private' } }]
})
const publishBot: PlanRequest = {
  kind: 'save', projects: [{ slug: 'teapot', orcaRepoId: 'teapot' }],
  bots: [{ slug: 'fern', orcaBotId: 'fern-id', manifest,
    source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/fern' } }]
}

function value<T>(result: Reply<T>): T {
  assert.ok(result.ok, JSON.stringify(result))
  return result.value
}

function write(folder: string, files: Record<string, string | Buffer>) {
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true })
    writeFileSync(join(folder, path), data)
  }
}

/** Every file below `folder`, `.git` included, with its exact contents and mode. */
function fingerprint(folder: string) {
  const found: Record<string, string> = {}
  function visit(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const stat = lstatSync(path)
      const key = relative(folder, path)
      if (stat.isDirectory()) {
        found[key] = 'folder'
        visit(path)
      } else {
        const data = stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)
        found[key] = stat.mode + ' ' + createHash('sha256').update(data).digest('hex')
      }
    }
  }
  if (existsSync(folder)) visit(folder)
  return found
}

type Bot = { id: string; name: string; agent: string; tools: string[]; settings: Record<string, string> }
type Repo = { worktreeBaseRef?: string; id: string; path: string; remoteUrl: string }

function createWorld(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'menagerie-e2e-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remotes = join(root, 'remotes')
  const config = join(root, 'gitconfig')
  // Git reads a backslash in this file as an escape, so Windows paths need forward slashes too.
  const address = remotes.replaceAll('\\', '/')
  writeFileSync(config, `[user]
  name = Example Person
  email = person@example.com
[init]
  defaultBranch = main
[core]
  autocrlf = false
[url "${address}/git.example.com/"]
  insteadOf = https://git.example.com/
[url "${address}/github.com/"]
  insteadOf = https://github.com/
`)
  // Windows needs its own variables. Inherited GIT_ ones could point these commands at a real repository.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
    HOME: root, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const bare = (url: string) => join(remotes, url.replace('https://', ''))
  for (const url of [PRIVATE, TEAPOT, GARDEN]) {
    mkdirSync(bare(url), { recursive: true })
    git(bare(url), 'init', '--quiet', '--bare')
  }
  function clone(url: string, folder: string) {
    mkdirSync(dirname(folder), { recursive: true })
    git(root, 'clone', '--quiet', url, folder)
    return folder
  }
  function commit(folder: string, message: string) {
    git(folder, 'add', '--all')
    git(folder, 'commit', '--quiet', '-m', message)
    git(folder, 'push', '--quiet', 'origin', 'HEAD:main')
  }
  for (const [url, name] of [[TEAPOT, 'teapot'], [GARDEN, 'moon-garden']]) {
    const folder = clone(url, join(root, 'seed', name))
    write(folder, { 'README.md': name + '\n' })
    commit(folder, 'First commit')
  }
  return {
    root, config, git, bare, clone, commit,
    refs: (url: string) => git(bare(url), 'for-each-ref', '--format=%(refname) %(objectname)'),
    files: (url: string, ref = 'main') => git(bare(url), 'ls-tree', '-r', '--name-only', ref).split('\n'),
    show: (url: string, path: string, ref = 'main') => git(bare(url), 'show', ref + ':' + path) + '\n'
  }
}
type World = ReturnType<typeof createWorld>

type MachineOptions = {
  /** Where this computer keeps projects, below its own folder. */
  projects?: string
  /** Settings and records left by an earlier worker on this computer. */
  earlier?: { bots: Bot[]; repos: Repo[]; storage: Record<string, unknown>; data: string }
}

async function createMachine(t: TestContext, world: World, name: string, options: MachineOptions = {}) {
  const home = join(world.root, name)
  const projectsRoot = join(home, options.projects ?? 'projects')
  const botsRoot = join(home, '.orca', 'bots')
  const userData = options.earlier?.data ?? join(home, 'data')
  mkdirSync(botsRoot, { recursive: true })
  mkdirSync(userData, { recursive: true })
  const orca = { bots: options.earlier?.bots ?? [] as Bot[], repos: options.earlier?.repos ?? [] as Repo[],
    offers: [] as Record<string, string>[], calls: [] as string[][], forgetErrors: [] as string[] }
  const state = {
    visibility: 'private' as 'private' | 'public',
    before: null as ((request: ExecRequest) => void) | null,
    failSet: false,
    availableAgents: null as null | { agent: string; models: { id: string; resolvedModel?: string }[]; error?: string }[]
  }
  const botFolder = (id: string) => join(botsRoot, 'local-' + id)

  // --- The fake Orca: keeps bots and projects the way the real one reports them ---
  async function cliRunner(_file: string, args: string[]) {
    const reply = (result: unknown) => JSON.stringify({ ok: true, result })
    if (args[0] === '--version') return '1.4.328'
    if (args[0] === 'status') return reply({ app: { running: true }, target: { kind: 'local' } })
    orca.calls.push(args)
    const flags: Record<string, string> = {}
    args.forEach((arg, i) => { if (arg.startsWith('--')) flags[arg.slice(2)] = args[i + 1] })
    const bot = orca.bots.find(item => item.name === flags.bot)
    const row = ({ id, path, remoteUrl, worktreeBaseRef }: Repo) =>
      ({ id, path, worktreeBaseRef, displayName: basename(path), kind: 'git', gitRemoteIdentity: { remoteUrl } })
    const command = args.slice(0, args[2] === 'add' || args[2] === 'forget' ? 3 : 2).join(' ')
    switch (command) {
      case 'repo list': return reply({ repos: orca.repos.map(row) })
      case 'repo add': {
        const repo = addRepo(flags.path)
        return reply({ repo: row(repo) })
      }
      case 'worktree ps': return reply({ worktrees: [] })
      case 'bot list': return reply({ bots: orca.bots.map(({ id, name, agent }) => ({ id, name, agent, paused: false })) })
      case 'bot create': {
        orca.offers.push(flags)
        return reply({})
      }
      case 'agent models': {
        if (state.availableAgents === null) throw new Error('Unexpected Orca command: agent models')
        return reply(state.availableAgents)
      }
    }
    assert.ok(bot, 'Unexpected Orca command: ' + command)
    switch (command) {
      case 'bot chats': return reply({ chats: [{ id: 'chat', lastTurn: { state: 'done' } }] })
      case 'bot tools': return reply({ own: bot.tools.map(tool => ({ name: tool })) })
      case 'bot tools add': {
        bot.tools.push(flags.name)
        return reply({})
      }
      case 'bot set': {
        if (state.failSet) {
          return JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: 'Unavailable model' } })
        }
        for (const key of ['agent', 'model', 'effort', 'code-work', 'questions']) {
          if (flags[key]) bot.settings[key] = flags[key]
        }
        bot.agent = flags.agent ?? bot.agent
        return reply({})
      }
      case 'bot memory forget': {
        const path = join(botFolder(bot.id), 'MEMORY.md')
        const lines = readFileSync(path, 'utf8').split('\n')
        const left = lines.filter(line => !line.includes(flags.fact))
        if (left.length < lines.length) {
          writeFileSync(path, left.join('\n'))
          return reply({})
        }
        orca.forgetErrors.push(flags.fact)
        return JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: FORGOTTEN } })
      }
    }
    throw new Error('Unexpected Orca command: ' + command)
  }
  function addRepo(path: string) {
    const existing = orca.repos.find(repo => repo.path === path)
    assert.equal(existing, undefined, 'Added the same project twice')
    const repo = { id: basename(path), path, remoteUrl: world.git(path, 'config', '--get', 'remote.origin.url') }
    orca.repos.push(repo)
    return repo
  }
  /** What Orca leaves on disk once the user has made a bot. */
  function addBot(
    files: Record<string, string | Buffer> = { 'SOUL.md': PURPOSE + '\n' },
    info: { id?: string; name?: string; agent?: string } = {}
  ) {
    const id = info.id ?? 'fern-id'
    const botName = info.name ?? 'Fern'
    const agent = info.agent ?? 'claude'
    orca.bots.push({ id, name: botName, agent, tools: [], settings: {} })
    write(botFolder(id), { 'bot.json': JSON.stringify({ id }), 'AGENTS.md': 'Made by Orca for ' + name,
      'CLAUDE.md': 'Made by Orca for ' + name, ...files })
    return botFolder(id)
  }

  // --- Real Git, except for the questions that would go to the internet ---
  const real = createProcessRunner()
  const exec: ProcessRunner['exec'] = async (request, runOptions) => {
    const answer = (exitCode: number, stdout: string, stderr = '') => ({ exitCode, stdout: Buffer.from(stdout), stderr })
    if (request.command === 'gh') {
      return request.args[0] === 'pr' ? answer(0, 'https://github.com/acme/teapot/pull/7\n') : answer(1, '')
    }
    if (request.args.includes('credential.helper=')) {
      const host = request.args.find(arg => arg.startsWith('https://'))!.split('/')[2]
      return state.visibility === 'public' ? answer(0, 'a'.repeat(40) + '\tHEAD\n')
        : answer(128, '', `fatal: could not read Username for 'https://${host}': terminal prompts disabled\n`)
    }
    state.before?.(request)
    return real.exec({ ...request, env: { ...request.env, HOME: world.root, GIT_CONFIG_GLOBAL: world.config,
      GIT_CONFIG_NOSYSTEM: '1' } }, runOptions)
  }
  const runner: ProcessRunner = { exec, async run(request, runOptions) {
    const result = await exec(request, runOptions)
    return { ...result, stdout: result.stdout.toString() }
  } }

  /** The bot open in Orca, for jobs that start from its page. */
  const focus = { path: botFolder('fern-id') }
  const host = mockHost({ results: {
    'workspace.readContext': () => ({ workspaceId: 'folder:open', branch: '', displayName: 'Bot', terminals: [] }),
    'workspace.list': () => ({ truncated: false, workspaces: [
      { id: 'folder:open', kind: 'folder', name: 'Bot', path: focus.path, branch: null, hostId: null }
    ] })
  }, settings: { privateRepoUrl: PRIVATE, orcaCliPath: process.execPath },
    storage: options.earlier?.storage ?? {} })
  const overrides: Record<string, string | null> = {}
  let workerOrca!: OrcaWorkerApi
  const deps = { userData, botsRoot, runner, cliRunner }
  const worker = await mountWorker({ default: orca => {
    workerOrca = { ...orca, storage: { ...orca.storage,
      async get(key) {
        const saved = await orca.storage.get(key)
        return key === 'settings' && saved && typeof saved === 'object' ? { ...saved, ...overrides } : saved
      } } }
    register(workerOrca, deps)
  } }, { host })
  t.after(async () => {
    await worker.deactivate()
    assert.deepEqual(worker.refusals, [])
  })

  const runJob = (request: PlanRequest) => worker.request('job.run', request) as Promise<Reply<JobRecord>>
  const inspect = async (request: PlanRequest) => {
    const r = await runtime(workerOrca, deps, { signal: null, onSpawn: null }, request)
    return prepare(r, request, '12345678')
  }
  async function finish(job: JobRecord) {
    for (let i = 0; i < 3000; i++) {
      const latest = value(await worker.request('job.get', { jobId: job.id }) as Reply<JobRecord>)
      if (latest.status !== 'running' && worker.posts.some(post => post.event === 'status.changed' &&
          (post.payload as { job: JobRecord }).job.id === job.id)) return latest
      await delay(10)
    }
    assert.fail('The job did not finish: ' + JSON.stringify(worker.logs))
  }
  /** Runs a direct job and asserts it succeeded. */
  async function apply(request: PlanRequest) {
    const job = await finish(value(await runJob(request)))
    assert.equal(job.status, 'succeeded', JSON.stringify(job))
    return job
  }
  /** Runs a job for the bot that is open in Orca and asserts it succeeded. */
  async function applyForBot(request: PlanRequest, orcaBotId: string) {
    const job = await finish(value(await worker.request('job.runForBot',
      { workspaceId: 'folder:open', orcaBotId, request }) as Reply<JobRecord>))
    assert.equal(job.status, 'succeeded', JSON.stringify(job))
    return job
  }
  /** A request with conflicts must fail cleanly and populate outcome.problems. */
  async function refused(request: PlanRequest) {
    const job = await finish(value(await runJob(request)))
    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error?.code, 'conflict', JSON.stringify(job))
    const conflicts = job.outcome?.problems ?? []
    assert.notEqual(conflicts.length, 0, JSON.stringify(job))
    return { conflicts, actions: job.outcome?.changes ?? [], job }
  }
  const folder = botFolder('fern-id')
  return { overrides, name, home, projectsRoot, botsRoot, userData, orca, state, host, worker, folder, addRepo, addBot,
    runJob, inspect, finish, apply, applyForBot, focus, refused,
    read: (path: string) => readFileSync(join(folder, path), 'utf8'),
    write: (files: Record<string, string | Buffer>) => write(folder, files),
    /** Everything Menagerie may only change in an approved job. */
    snapshot: () => ({ bots: fingerprint(botsRoot), projects: fingerprint(projectsRoot),
      orca: structuredClone({ bots: orca.bots, repos: orca.repos, offers: orca.offers }) }) }
}

/** Two computers with the same bot, both in step with the private repository. */
async function createPair(t: TestContext) {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  const b = await createMachine(t, world, 'b')
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY })
  b.addBot()
  await a.apply(CONNECT)
  await a.apply(saveBot())
  await b.apply(CONNECT)
  await b.apply(RESTORE)
  assert.equal(b.read('SOUL.md'), SOUL)
  assert.equal(b.read('MEMORY.md'), MEMORY)
  return { world, a, b }
}

const lines = (text: string) => text.split('\n').filter(line => line !== '').sort()
const mutating = (call: string[]) => /^(repo (add|set)|bot (create|set|memory|tools add))/.test(call.join(' '))

test('a second computer is set up from the first one, and restoring again does nothing', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a', { projects: 'dev' })
  const b = await createMachine(t, world, 'b', { projects: 'My Work/Orca Projects' })
  a.addRepo(world.clone(TEAPOT, join(a.projectsRoot, 'teapot')))
  a.addRepo(world.clone(GARDEN, join(a.projectsRoot, 'games', 'moon-garden')))
  const binary = Buffer.from([0, 255, 13, 10, 128])
  a.addBot({
    // The first computer writes Windows line ends.
    'SOUL.md': SOUL.replaceAll('\n', '\r\n'), 'MEMORY.md': MEMORY.replaceAll('\n', '\r\n'),
    'memory/plants/cactus.md': 'Once a month.\n', 'skills/watering/SKILL.md': 'Water the driest plant first.\n',
    'skills/watering/run.sh': '#!/bin/sh\necho drip\n', 'skills/watering/icon.bin': binary,
    'notes.txt': 'Not part of the bot.\n'
  })
  chmodSync(join(a.folder, 'skills/watering/run.sh'), 0o755)

  await a.apply(CONNECT)
  await a.apply({ ...saveBot(), projects: [
    { slug: 'teapot', orcaRepoId: 'teapot' }, { slug: 'moon-garden', orcaRepoId: 'moon-garden' }
  ] } as PlanRequest)
  // Exactly the portable files: nothing Orca made, and nothing Menagerie does not know.
  assert.deepEqual(world.files(PRIVATE), [
    '.gitattributes', '.gitignore', 'bots/fern/MEMORY.md', 'bots/fern/binding.json', 'bots/fern/blueprint/SOUL.md',
    'bots/fern/blueprint/bot.json', 'bots/fern/blueprint/skills/watering/SKILL.md',
    'bots/fern/blueprint/skills/watering/icon.bin', 'bots/fern/blueprint/skills/watering/run.sh',
    'bots/fern/memory/plants/cactus.md', 'menagerie.json', 'projects/moon-garden.json', 'projects/teapot.json'
  ])
  assert.equal(JSON.parse(world.show(PRIVATE, 'projects/moon-garden.json')).directory, 'moon-garden')
  const shared = world.files(PRIVATE).map(path => world.show(PRIVATE, path)).join('')
  assert.equal(shared.includes(world.root) || shared.includes('Made by Orca'), false)
  const before = world.refs(PRIVATE)

  const restore: PlanRequest = { kind: 'restore', botSlugs: ['fern'], projectSlugs: ['moon-garden', 'teapot'], cloneRoot: b.projectsRoot }
  await b.apply(CONNECT)
  const missing = await b.refused({ ...restore, cloneRoot: null })
  assert.match(missing.conflicts[0].message, /choose a folder.*Restore/i)
  const first = (await b.inspect(restore)).plan
  assert.deepEqual(first.actions.map(({ id, needsUser }) => [id, needsUser]), [
    ['clone-project:moon-garden', false], ['register-project:moon-garden', false],
    ['clone-project:teapot', false], ['register-project:teapot', false], ['offer-bot:fern', true]
  ])
  await b.apply(restore)
  assert.deepEqual(b.orca.offers.map(({ name, agent }) => [name, agent]), [['Fern', 'claude']])
  assert.equal(readFileSync(join(b.projectsRoot, 'moon-garden', 'README.md'), 'utf8'), 'moon-garden\n')
  assert.deepEqual(b.orca.repos.map(repo => repo.path).sort(),
    [join(b.projectsRoot, 'moon-garden'), join(b.projectsRoot, 'teapot')])

  // The user accepts the bot in Orca, then restores its files.
  b.addBot()
  const restored = await b.apply({ ...restore, cloneRoot: null })
  assert.deepEqual(restored.outcome?.steps.map(step => step.summary),
    ['In Bot Settings for "Fern", turn on "Use worker agents" and turn on "Track tasks and questions".'])
  assert.equal(b.read('SOUL.md'), SOUL)
  assert.equal(b.read('MEMORY.md'), MEMORY)
  assert.equal(b.read('memory/plants/cactus.md'), 'Once a month.\n')
  assert.equal(b.read('skills/watering/SKILL.md'), 'Water the driest plant first.\n')
  assert.deepEqual(readFileSync(join(b.folder, 'skills/watering/icon.bin')), binary)
  if (process.platform !== 'win32') assert.ok(statSync(join(b.folder, 'skills/watering/run.sh')).mode & 0o100)
  assert.equal(b.read('AGENTS.md'), 'Made by Orca for b')
  assert.equal(b.read('CLAUDE.md'), 'Made by Orca for b')
  assert.equal(existsSync(join(b.folder, 'notes.txt')), false)
  assert.deepEqual(b.orca.bots[0].tools, ['watering-can'])
  assert.deepEqual(b.orca.bots[0].settings,
    { model: 'example-model-1', effort: 'high' })

  const again = await b.apply(restore)
  assert.equal(again.progress?.message, 'Everything is already up to date.')
  assert.deepEqual(again.outcome?.changes, [])
  // Saving from here has nothing to say either: the other folders and line ends are not shared changes.
  const save = await b.apply({ ...saveBot(null), projects: [
    { slug: 'teapot', orcaRepoId: 'teapot' }, { slug: 'moon-garden', orcaRepoId: 'moon-garden' }
  ] } as PlanRequest)
  assert.equal(save.progress?.message, 'Everything is already up to date.')
  assert.equal(world.refs(PRIVATE), before)
})

test('internal planning changes nothing in Orca, bot files, project folders or the shared repositories', async t => {
  const { world, a, b } = await createPair(t)
  const c = await createMachine(t, world, 'c')
  a.addRepo(world.clone(TEAPOT, join(a.projectsRoot, 'teapot')))
  const plans: [typeof a, PlanRequest][] = [
    [c, CONNECT], [a, saveBot()], [a, publishBot], [b, { ...RESTORE, projectSlugs: ['teapot'], cloneRoot: b.projectsRoot } as PlanRequest]
  ]
  await a.apply({ kind: 'save', projects: [{ slug: 'teapot', orcaRepoId: 'teapot' }], bots: [] })
  a.write({ 'SOUL.md': 'A new soul.\n', 'MEMORY.md': '- Only this\n' })
  await a.apply(saveBot())
  a.write({ 'SOUL.md': 'An even newer soul.\n' })
  const look = () => [a.snapshot(), b.snapshot(), c.snapshot(), world.refs(PRIVATE), world.refs(TEAPOT)]
  const before = look()
  a.orca.calls.length = b.orca.calls.length = 0
  for (const [machine, request] of plans) {
    const { plan } = await machine.inspect(request)
    assert.deepEqual(plan.conflicts, [])
    assert.notEqual(plan.actions.length, 0)
  }
  assert.deepEqual(look(), before)
  assert.deepEqual([...a.orca.calls, ...b.orca.calls, ...c.orca.calls].filter(mutating), [])
})

test('secrets stop a save wherever they are, and are never repeated', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  // Put together here so that no scanner takes this file for a leak.
  const secret = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
  const clean = { 'SOUL.md': SOUL, 'MEMORY.md': MEMORY, 'skills/watering/SKILL.md': 'Water it.\n' }
  a.addBot(clean)
  a.addRepo(world.clone(TEAPOT, join(a.projectsRoot, 'teapot')))
  await a.apply(CONNECT)
  const withTool = (command: string) => saveBot({ ...manifest, tools: [{ kind: 'command', name: 'can', command }] })
  const withProject: PlanRequest = { kind: 'save', projects: [{ slug: 'teapot', orcaRepoId: 'teapot' }], bots: [] }
  const cases: [string, PlanRequest, () => void][] = [
    ['SOUL.md', saveBot(), () => a.write({ 'SOUL.md': `Use ${secret} to sign in.\n` })],
    ['MEMORY.md', saveBot(), () => a.write({ 'MEMORY.md': `- The token is ${secret}\n` })],
    ['a skill', saveBot(), () => a.write({ 'skills/watering/SKILL.md': `export TOKEN=${secret}\n` })],
    ['an MCP command flag', withTool(`npx -y @example/can --token ${secret}`), () => {}],
    ['an MCP command argument', withTool(`npx -y @example/can ${secret}`), () => {}],
    ['a remote address', withProject, () => {
      a.orca.repos[0].remoteUrl = `https://person:${secret}@github.com/acme/teapot.git`
    }]
  ]
  for (const [name, request, plant] of cases) {
    a.write(clean)
    a.orca.repos[0].remoteUrl = TEAPOT
    plant()
    const reply = await a.runJob(request)
    assert.equal(JSON.stringify(reply).includes(secret), false, name + ' was repeated')
    if (reply.ok) {
      const done = await a.finish(reply.value)
      assert.equal(done.status, 'failed', name + ' was not blocked')
      assert.equal(JSON.stringify(done).includes(secret), false, name + ' was repeated in job')
      assert.notEqual(done.outcome?.problems.length ?? 0, 0, name + ' had no outcome problem')
    }
    assert.equal(world.refs(PRIVATE), '', name + ' was pushed')
  }
  a.write(clean)
  a.orca.repos[0].remoteUrl = TEAPOT
  a.write({ 'SOUL.md': secret })
  const job = await a.finish(value(await a.runJob(saveBot())))
  assert.equal(job.status, 'failed')
  assert.equal(world.refs(PRIVATE), '')
  const records = JSON.stringify([job, a.worker.posts, a.worker.logs, a.host.data().storage])
  assert.equal(records.includes(secret), false)
  const kept = readdirSync(a.userData, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
  assert.ok(kept.length > 0)
  assert.deepEqual(kept.filter(path => readFileSync(path).includes(secret)), [])
  // Git compresses what it stores, so ask it for the contents.
  const clones = kept.filter(path => basename(path) === 'HEAD' && basename(dirname(path)) === '.git').map(dirname)
  assert.equal(clones.length, 1)
  assert.equal(world.git(clones[0], 'cat-file', '--batch-all-objects', '--batch').includes(secret), false)
  // Without them the same bot can be saved.
  a.write(clean)
  await a.apply(saveBot())
})

test('a public repository is refused, also when it becomes public mid-job before push', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY })
  a.state.visibility = 'public'
  const expectPublic = async (request: PlanRequest) => {
    const job = await a.finish(value(await a.runJob(request)))
    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error?.code, 'repo_public', JSON.stringify(job))
  }
  await expectPublic(CONNECT)
  a.state.visibility = 'private'
  await a.apply(CONNECT)
  // Flip visibility to public after prepare() passes, right before store.publish() pushes.
  let flipped = false
  a.state.before = request => {
    if (!flipped && request.args.includes('commit-tree')) {
      flipped = true
      a.state.visibility = 'public'
    }
  }
  await expectPublic(saveBot())
  assert.equal(flipped, true)
  a.state.before = null
  await expectPublic(saveBot())
  assert.equal(world.refs(PRIVATE), '')
})

test('a shared blueprint never holds memory', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY, 'memory/plants/cactus.md': 'Once a month.\n' })
  a.addRepo(world.clone(TEAPOT, join(a.projectsRoot, 'teapot')))
  await a.apply(CONNECT)
  const before = world.refs(TEAPOT)
  for (const path of ['skills/watering/MEMORY.md', 'skills/memory/plants.md']) {
    a.write({ [path]: 'Remembered.\n' })
    await a.refused(publishBot)
    rmSync(join(a.folder, 'skills'), { recursive: true })
  }
  assert.equal(world.refs(TEAPOT), before)
  const { branch } = (await a.apply(publishBot)).publications[0]
  assert.deepEqual(world.files(TEAPOT, branch),
    ['.menagerie/bots/fern/SOUL.md', '.menagerie/bots/fern/bot.json', '.menagerie/menagerie.json', 'README.md'])
  assert.deepEqual(world.files(PRIVATE).filter(path => path.startsWith('bots/')),
    ['bots/fern/MEMORY.md', 'bots/fern/binding.json', 'bots/fern/memory/plants/cactus.md'])

  // Someone puts memory in the project by hand: Menagerie neither reads it nor builds on it.
  const other = world.clone(TEAPOT, join(world.root, 'other'))
  write(other, { '.menagerie/bots/fern/MEMORY.md': MEMORY })
  world.commit(other, 'Add memory by hand')
  const after = world.refs(TEAPOT)
  const failed = await a.finish(value(await a.runJob(publishBot)))
  assert.equal(failed.status, 'failed', JSON.stringify(failed))
  assert.equal(world.refs(TEAPOT), after)
})

test('publishing a blueprint leaves a busy checkout alone, and works again after the merge', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY })
  const checkout = world.clone(TEAPOT, join(a.projectsRoot, 'teapot'))
  a.addRepo(checkout)
  world.git(checkout, 'switch', '--quiet', '-c', 'feature/lid')
  write(checkout, { 'lid.txt': 'Committed only here.\n' })
  world.git(checkout, 'add', 'lid.txt')
  world.git(checkout, 'commit', '--quiet', '-m', 'Start on the lid')
  write(checkout, { 'staged.txt': 'Staged.\n' })
  world.git(checkout, 'add', 'staged.txt')
  write(checkout, { 'README.md': 'Not staged.\n', 'untracked.txt': 'New.\n' })
  const untouched = fingerprint(checkout)

  await a.apply(CONNECT)
  const main = world.git(world.bare(TEAPOT), 'rev-parse', 'main')
  const first = (await a.apply(publishBot)).publications[0]
  assert.match(first.branch, /^menagerie\/fern-[a-z0-9]{6,12}$/)
  assert.equal(first.prUrl, 'https://github.com/acme/teapot/pull/7')
  assert.equal(world.git(world.bare(TEAPOT), 'rev-parse', 'main'), main)
  assert.equal(world.git(world.bare(TEAPOT), 'rev-parse', first.branch + '^'), main)
  assert.equal(world.show(TEAPOT, '.menagerie/bots/fern/SOUL.md', first.branch), SOUL)
  assert.deepEqual(fingerprint(checkout), untouched)

  // The pull request is merged on the server, and the project moves on.
  const other = world.clone(TEAPOT, join(world.root, 'other'))
  world.git(other, 'merge', '--quiet', '--no-ff', '-m', 'Merge the blueprint', 'origin/' + first.branch)
  write(other, { 'spout.txt': 'Unrelated work.\n' })
  world.commit(other, 'Add a spout')

  const edited = SOUL + '\nNever water at noon.\n'
  a.write({ 'SOUL.md': edited })
  const second = (await a.apply(publishBot)).publications[0]
  assert.notEqual(second.branch, first.branch)
  assert.equal(world.show(TEAPOT, '.menagerie/bots/fern/SOUL.md', second.branch), edited)
  assert.equal(world.git(world.bare(TEAPOT), 'diff', '--name-only', 'main', second.branch), '.menagerie/bots/fern/SOUL.md')
  assert.deepEqual(fingerprint(checkout), untouched)
})

test('facts added on both computers survive, and a fact removed on one is forgotten on the other', async t => {
  const { world, a, b } = await createPair(t)
  const fromA = '- The fern likes rain'
  const fromB = '- The ivy climbs fast'
  a.write({ 'MEMORY.md': MEMORY + fromA + '\n' })
  b.write({ 'MEMORY.md': MEMORY + fromB + '\n' })
  await a.apply(saveBot())
  await b.apply(RESTORE)
  await b.apply(saveBot(null))
  await a.apply(RESTORE)
  const all = lines(MEMORY + fromA + '\n' + fromB)
  for (const text of [a.read('MEMORY.md'), b.read('MEMORY.md'), world.show(PRIVATE, 'bots/fern/MEMORY.md')]) {
    assert.deepEqual(lines(text), all)
  }
  assert.deepEqual([...a.orca.calls, ...b.orca.calls].filter(call => call.includes('forget')), [])

  a.write({ 'MEMORY.md': a.read('MEMORY.md').replace('- The orchid likes shade\n', '') })
  await a.apply(saveBot())
  await b.apply(RESTORE)
  const forgets = b.orca.calls.filter(call => call.includes('forget'))
  assert.equal(forgets.length, 1)
  assert.equal(forgets[0][forgets[0].indexOf('--fact') + 1], 'The orchid likes shade')
  // Orca answered with its "no such fact" error, and the job still succeeded.
  assert.deepEqual(b.orca.forgetErrors, ['The orchid likes shade'])
  assert.deepEqual(lines(b.read('MEMORY.md')), all.filter(line => !line.includes('orchid')))
  assert.equal((await b.apply(RESTORE)).progress?.message, 'Everything is already up to date.')
})

test('different edits to SOUL.md stop the sync and keep both versions', async t => {
  const { world, a, b } = await createPair(t)
  a.write({ 'SOUL.md': 'Prefers mornings.\n' })
  b.write({ 'SOUL.md': 'Prefers evenings.\n' })
  await a.apply(saveBot())
  const refs = world.refs(PRIVATE)
  const before = b.snapshot()
  for (const request of [RESTORE, saveBot(null)]) {
    const { conflicts } = await b.refused(request)
    assert.ok(conflicts.some(({ path }) => path.endsWith('SOUL.md')), JSON.stringify(conflicts))
  }
  assert.deepEqual(b.snapshot(), before)
  assert.equal(b.read('SOUL.md'), 'Prefers evenings.\n')
  assert.equal(world.refs(PRIVATE), refs)
  assert.equal(world.show(PRIVATE, 'bots/fern/blueprint/SOUL.md'), 'Prefers mornings.\n')
})

test('without a record of the last sync nothing counts as removed', async t => {
  const { a, b } = await createPair(t)
  a.write({ 'MEMORY.md': '- The cactus likes sun\n- The fern likes rain\n' })
  await a.apply(saveBot())
  const bases = readdirSync(b.userData).filter(name => name.startsWith('bases-'))
  assert.equal(bases.length, 1)
  rmSync(join(b.userData, bases[0]), { recursive: true })
  await b.apply(RESTORE)
  assert.deepEqual(lines(b.read('MEMORY.md')), lines(MEMORY + '- The fern likes rain'))
  assert.deepEqual(b.orca.calls.filter(call => call.includes('forget')), [])
})

test('a folder that holds something else is never taken over', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  const b = await createMachine(t, world, 'b')
  a.addRepo(world.clone(TEAPOT, join(a.projectsRoot, 'teapot')))
  await a.apply(CONNECT)
  await a.apply({ kind: 'save', projects: [{ slug: 'teapot', orcaRepoId: 'teapot' }], bots: [] })
  await b.apply(CONNECT)
  const restore: PlanRequest = { kind: 'restore', botSlugs: [], projectSlugs: ['teapot'], cloneRoot: b.projectsRoot }
  const other = world.clone(GARDEN, join(b.projectsRoot, 'other'))
  b.addRepo(other)
  const nested = await b.refused({ ...restore, cloneRoot: other })
  assert.match(nested.conflicts[0].message, /outside other projects/)
  assert.equal(existsSync(join(other, 'teapot')), false)
  const folder = join(b.projectsRoot, 'teapot')
  // First a clone of another repository, then a folder without Git.
  for (const fill of [
    () => {
      world.clone(GARDEN, folder)
      write(folder, { 'draft.txt': 'Unsaved work.\n' })
    },
    () => write(folder, { 'draft.txt': 'No Git here.\n' })
  ]) {
    fill()
    const before = b.snapshot()
    const { conflicts, actions } = await b.refused(restore)
    assert.deepEqual(actions, [])
    assert.ok(conflicts.some(({ path }) => path === folder), JSON.stringify(conflicts))
    assert.deepEqual(b.snapshot(), before)
    rmSync(folder, { recursive: true })
  }
  assert.deepEqual(b.orca.calls.filter(mutating), [])
})

test('a restore cut off by a crash is reported, and finishes without duplicates', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  const b = await createMachine(t, world, 'b')
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY })
  a.addRepo(world.clone(TEAPOT, join(a.projectsRoot, 'teapot')))
  a.addRepo(world.clone(GARDEN, join(a.projectsRoot, 'moon-garden')))
  await a.apply(CONNECT)
  await a.apply({ ...saveBot(), projects: [
    { slug: 'teapot', orcaRepoId: 'teapot' }, { slug: 'moon-garden', orcaRepoId: 'moon-garden' }
  ] } as PlanRequest)
  await b.apply(CONNECT)
  b.addBot()
  const restore: PlanRequest = { kind: 'restore', botSlugs: ['fern'], projectSlugs: ['moon-garden', 'teapot'], cloneRoot: b.projectsRoot }

  // Copy what is on disk at the second clone: the first project is done, the job is still running.
  const data = join(b.home, 'data-after-crash')
  let storage: Record<string, unknown> | null = null
  b.state.before = request => {
    if (request.args[0] !== 'clone' || request.args.at(-2) !== TEAPOT) return
    cpSync(b.userData, data, { recursive: true })
    storage = structuredClone(b.host.data().storage)
    throw new Error('Crash')
  }
  const job = value(await b.runJob(restore))
  await b.finish(job)
  assert.ok(storage)
  assert.deepEqual(b.orca.repos.map(repo => repo.id), ['moon-garden'])

  // The process that held the lock is gone, and its last sign of life was a while ago.
  const record = JSON.parse(readFileSync(join(data, 'job.json'), 'utf8'))
  assert.deepEqual([record.id, record.status], [job.id, 'running'])
  const past = 10 * 60_000
  writeFileSync(join(data, 'job.json'), JSON.stringify({ ...record, startedAt: record.startedAt - past,
    heartbeatAt: record.heartbeatAt - past }))
  const [owner] = readdirSync(join(data, 'job.lock'))
  const gone = spawnSync('git', ['--version']).pid
  renameSync(join(data, 'job.lock', owner), join(data, 'job.lock', owner.replace(/^\d+/, String(gone))))

  const restarted = await createMachine(t, world, 'b',
    { earlier: { bots: b.orca.bots, repos: b.orca.repos, storage, data } })
  const recovered = value(await restarted.worker.request('job.get', { jobId: job.id }) as Reply<JobRecord>)
  assert.deepEqual([recovered.status, recovered.error?.code, recovered.childPid], ['interrupted', 'interrupted', null])
  assert.deepEqual(restarted.host.data().storage.job, recovered)

  const { plan } = await restarted.inspect(restore)
  assert.equal(plan.actions.some(action => action.projectSlug === 'moon-garden'), false)
  await restarted.apply(restore)
  assert.deepEqual(readdirSync(b.projectsRoot).sort(), ['moon-garden', 'teapot'])
  assert.deepEqual(restarted.orca.repos.map(repo => repo.id), ['moon-garden', 'teapot'])
  assert.equal(restarted.orca.bots.length, 1)
  assert.deepEqual(restarted.orca.bots[0].tools, ['watering-can'])
  assert.equal(restarted.read('MEMORY.md'), MEMORY)
  assert.equal((await restarted.apply(restore)).progress?.message, 'Everything is already up to date.')
})

test('the plugin starts with its own defaults inside an empty home folder', {
  skip: process.platform === 'win32' && 'the stand-in Orca command is a shell script'
}, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'menagerie-e2e-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const command = join(home, 'orca-stand-in')
  writeFileSync(command, `#!/bin/sh
case "$1 $2" in
  '--version '*) echo 1.4.328 ;;
  'status '*) echo '{"ok":true,"result":{"app":{"running":true},"target":{"kind":"local"}}}' ;;
  'repo list') echo '{"ok":true,"result":{"repos":[]}}' ;;
  'bot list') echo '{"ok":true,"result":{"bots":[{"id":"fern-id","name":"Fern","agent":"claude","paused":false}]}}' ;;
  *) exit 1 ;;
esac
`)
  chmodSync(command, 0o755)
  for (const [name, setting] of Object.entries({ HOME: home, XDG_DATA_HOME: join(home, 'share') })) {
    const before = process.env[name]
    process.env[name] = setting
    t.after(() => {
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    })
  }
  assert.equal(homedir(), home)
  const worker = await mountWorker({ default: activate }, { host: mockHost({ settings: { orcaCliPath: command } }) })
  t.after(() => worker.deactivate())
  const status = value(await worker.request('status.get'))
  assert.deepEqual([status.repo, status.configIssues], [null, []])
  assert.deepEqual(status.bots.map(bot => [bot.name, bot.state]), [['Fern', 'not_saved']])
  const checks = value(await worker.request('doctor.run')).checks
  assert.deepEqual(checks.map(check => [check.id, check.result]), [['settings', 'warning'], ['orca', 'ok'], ['git', 'ok'], ['backup-folder', 'ok']])
  assert.equal(existsSync(join(home, '.orca')), false)
})

test('the source has no database access and only known imports, and the examples are made up', () => {
  const read = (folder: string) => readdirSync(join(REPOSITORY, folder), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .map(path => [relative(REPOSITORY, path), readFileSync(path, 'utf8')])
  const source = read('src')
  assert.ok(source.length > 40)
  for (const [path, text] of source) {
    assert.doesNotMatch(text, /\bDatabaseSync\b|\bnew\s+Database\b|(?:node|bun):sqlite/i, path)
    for (const [, name] of text.matchAll(/(?<![.\w])(?:(?:from|import)\s+|(?:import|require)\s*\(\s*)['"]([^'"]+)['"]/g)) {
      assert.match(name, /^(?:\.{1,2}\/|node:(?!sqlite)|orca(?:\/worker|\/testing)?$)/, path)
    }
  }
  const examples = read(join('test', 'fixtures'))
  assert.ok(examples.length > 5)
  for (const [path, text] of examples) {
    assert.doesNotMatch(path + '\n' + text, /piper|grisson|\/home\/|\/Users\/|[A-Z]:\\/i, path)
    for (const [, host] of text.matchAll(/(?:https?:\/\/|@)([\w-]+(?:\.[\w-]+)+)/g)) {
      assert.match(host, /(?:^|\.)example\.com$/, path)
    }
  }
})

test('Connect creates an empty visible clone, Save advances it and Check setup tracks changes', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  const status = async () => value(await a.worker.request('status.get')).backupFolder
  const check = async () => value(await a.worker.request('doctor.run')).checks.find(c => c.label === 'Backup folder')!
  assert.equal(await status(), null)
  assert.match((await check()).detail!, /not configured/)
  const parent = a.overrides.backupParentDir = join(a.home, 'backup')
  const path = join(parent, 'private')
  assert.equal((await status())?.state, 'not_created')
  assert.ok((await a.inspect(CONNECT)).plan.actions.some(action => action.kind === 'update-backup-folder'))
  const connected = await a.apply(CONNECT)
  assert.equal(connected.progress, null, JSON.stringify(connected))
  assert.equal(world.git(path, 'config', '--get', 'remote.origin.url'), PRIVATE)
  a.addBot({ 'SOUL.md': SOUL })
  for (const soul of [SOUL, SOUL + 'More instructions.\n']) {
    a.write({ 'SOUL.md': soul })
    const saved = await a.apply(saveBot())
    assert.equal(saved.progress, null, JSON.stringify(saved))
    assert.equal(world.git(path, 'rev-parse', 'HEAD'), world.git(world.bare(PRIVATE), 'rev-parse', 'main'))
    assert.equal((await status())?.state, 'up_to_date')
    assert.equal((await check()).result, 'ok')
  }
  const b = await createMachine(t, world, 'b')
  await b.apply(CONNECT)
  b.addBot()
  await b.apply(RESTORE)
  b.write({ 'SOUL.md': 'Changed on B.\n' })
  await b.apply(saveBot(null))
  assert.equal((await status())?.state, 'behind')
  await a.apply(RESTORE)
  assert.equal((await status())?.state, 'up_to_date')
  a.write({ 'SOUL.md': 'New on A.\n' })
  write(path, { 'late.txt': 'mine' })
  const before = fingerprint(path)
  const job = await a.apply(saveBot(null))
  assert.match(job.progress!.message, /Backup folder left alone/)
  assert.equal((await check()).result, 'warning')
  assert.deepEqual(fingerprint(path), before)
  a.overrides.backupParentDir = ''
  assert.equal(await status(), null)
  assert.deepEqual(fingerprint(path), before)
})

test('a missing purpose round trips through a v1 manifest and an offered bot', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  const b = await createMachine(t, world, 'b')
  a.addBot({ 'SOUL.md': SOUL })
  await a.apply(CONNECT)
  await a.apply(saveBot({ ...manifest, purpose: null }))
  const saved = parseBotManifest(JSON.parse(world.show(PRIVATE, 'bots/fern/blueprint/bot.json')))
  assert.ok(saved.ok)
  assert.equal(saved.value.purpose, PURPOSE)
  await b.apply(CONNECT)
  await b.apply(RESTORE)
  assert.equal(b.orca.offers[0].purpose, PURPOSE)
  b.addBot()
  await b.apply(RESTORE)
  assert.equal(b.read('SOUL.md'), SOUL)
  assert.equal((await b.apply(RESTORE)).progress?.message, 'Everything is already up to date.')
})

test('a contributor imports committed files without private settings and exposes tools on summary', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  Object.assign(a.overrides, { privateRepoUrl: null })
  a.state.visibility = 'public'
  const project = world.clone(TEAPOT, join(a.home, 'teapot'))
  a.addRepo(project)
  a.orca.repos[0].worktreeBaseRef = 'origin/main'
  const folder = join(project, '.menagerie/bots/fern')
  write(folder, { 'bot.json': JSON.stringify(manifest), 'SOUL.md': SOUL, 'skills/grow/SKILL.md': 'Grow.\n' })
  world.commit(project, 'Share Fern')
  world.git(project, 'checkout', '-b', 'feature', 'HEAD~1')
  assert.equal(existsSync(folder), false)
  const shared = async () => value(await a.worker.request('status.get')).projectBlueprints
  const [item] = await shared()
  assert.equal(item.baseRef, 'main')
  assert.equal(item.botSlug, 'fern')
  assert.equal(item.installedLocally, false)
  assert.deepEqual(item.tools, ['watering-can: npx -y @example/watering-can'])
  const request: PlanRequest = { kind: 'import-blueprint', repoUrl: TEAPOT.slice(0, -4), baseRef: 'main', botSlug: 'fern' }
  const firstOffer = await a.apply(request)
  const warnings = (firstOffer.outcome?.warnings ?? []).join(' ')
  for (const text of ['skills/grow/SKILL.md', 'SOUL.md', manifest.tools[0].name, 'npx -y', 'stays local']) {
    assert.ok(warnings.includes(text), warnings)
  }
  assert.equal(a.orca.offers[0].purpose, PURPOSE)
  a.addBot({ 'SOUL.md': PURPOSE, 'MEMORY.md': MEMORY, 'memory/data': Buffer.from([255, 0, 1]) })
  const memory = fingerprint(join(a.folder, 'memory'))
  assert.equal((await shared())[0].installedLocally, true)
  world.git(project, 'checkout', 'main')
  write(folder, { 'SOUL.md': SOUL + 'Changed.\n' })
  world.commit(project, 'Update instructions')
  a.write({ 'skills/mine/SKILL.md': 'A local skill.\n' })
  const before = fingerprint(project)
  const job = await a.apply(request)
  assert.ok(job.outcome?.steps.some(step => /Bot Settings/.test(step.summary)))
  assert.deepEqual(job.publications, [])
  assert.deepEqual(fingerprint(project), before)
  assert.equal(a.read('SOUL.md'), SOUL + 'Changed.\n')
  assert.equal(a.read('skills/grow/SKILL.md'), 'Grow.\n')
  assert.equal(a.read('MEMORY.md'), MEMORY)
  assert.deepEqual(fingerprint(join(a.folder, 'memory')), memory)
  assert.equal(a.orca.bots[0].settings.model, manifest.model)
  assert.deepEqual(a.orca.bots[0].tools, ['watering-can'])
  assert.equal(world.refs(PRIVATE), '')
})

for (const change of ['tracked edit', 'untracked file', 'unpushed commit']) {
  test('every visible backup byte survives status, Save and Restore despite ' + change, async t => {
    const { world, a, b } = await createPair(t)
    const parent = a.overrides.backupParentDir = join(a.home, 'backups')
    const path = join(parent, 'private')
    await a.apply(CONNECT)
    if (change === 'tracked edit') write(path, { 'menagerie.json': 'hand edited' })
    else write(path, { 'mine.bin': Buffer.from([0, 1, 255]) })
    if (change === 'unpushed commit') {
      world.git(path, 'add', 'mine.bin')
      world.git(path, 'commit', '-m', 'Local only')
    }
    const before = fingerprint(path)
    assert.ok(Object.keys(before).includes(join('.git', 'HEAD')))
    const unchanged = () => assert.deepEqual(fingerprint(path), before)
    for (const request of [saveBot(null), RESTORE]) {
      if (request.kind === 'save') a.write({ 'SOUL.md': 'New instructions.\n' })
      else {
        await b.apply(RESTORE)
        b.write({ 'SOUL.md': 'From B.\n' })
        await b.apply(saveBot(null))
      }
      const status = value(await a.worker.request('status.get'))
      assert.equal(status.backupFolder?.state, change === 'unpushed commit' ? 'diverged' : 'dirty')
      unchanged()
      const job = await a.apply(request)
      assert.ok(job.outcome?.warnings.includes(status.backupFolder!.detail))
      assert.match(job.progress!.message, /Backup folder left alone/)
      unchanged()
    }
    assert.equal(a.read('SOUL.md'), 'From B.\n')
  })
}

test('a visible edit during the private push leaves Save successful', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  const parent = a.overrides.backupParentDir = join(a.home, 'backup')
  const path = join(parent, 'private')
  await a.apply(CONNECT)
  a.addBot()
  let duringPush: ReturnType<typeof fingerprint> | null = null
  a.state.before = request => {
    if (!request.args.includes('push')) return
    write(path, { 'late.txt': 'mine' })
    duringPush = fingerprint(path)
  }
  const job = await a.apply(saveBot())
  assert.ok(duringPush)
  assert.match(job.progress!.message, /Backup folder left alone/)
  assert.equal(job.outcome?.changes.some(item => /backup folder/i.test(item)), false, JSON.stringify(job.outcome?.changes))
  assert.deepEqual(fingerprint(path), duringPush)
  assert.ok(world.files(PRIVATE).includes('bots/fern/blueprint/bot.json'))
})

test('Restore still applies when a synced folder gains an untracked file', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  a.addBot({ 'SOUL.md': SOUL })
  await a.apply(CONNECT)
  await a.apply(saveBot())
  const b = await createMachine(t, world, 'b')
  b.addBot()
  const path = join(b.home, 'private')
  b.overrides.backupParentDir = b.home
  await b.apply(CONNECT)
  assert.equal(value(await b.worker.request('status.get')).backupFolder?.state, 'up_to_date')
  write(path, { 'mine.bin': Buffer.from([0, 255, 1]) })
  const before = fingerprint(path)
  const job = await b.apply(RESTORE)
  assert.match(job.progress!.message, /Backup folder left alone/)
  assert.equal(b.read('SOUL.md'), SOUL)
  assert.deepEqual(fingerprint(path), before)
})

test('Save leaves a hand commit in a dirty backup folder untouched', async t => {
  const { world, a } = await createPair(t)
  a.overrides.backupParentDir = a.home
  const path = join(a.home, 'private')
  await a.apply(CONNECT)
  write(path, { 'mine.txt': 'Personal changes' })
  a.write({ 'SOUL.md': 'New instructions.\n' })
  assert.equal(value(await a.worker.request('status.get')).backupFolder?.state, 'dirty')
  world.git(path, 'add', 'mine.txt')
  world.git(path, 'commit', '-m', 'Local only')
  const before = fingerprint(path)
  const job = await a.apply(saveBot(null))
  assert.match(job.progress!.message, /Backup folder left alone/)
  assert.equal(world.show(PRIVATE, 'bots/fern/blueprint/SOUL.md'), 'New instructions.\n')
  assert.deepEqual(fingerprint(path), before)
})

test('only imports from the same project and branch reuse a saved bot base', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  const project = world.clone(TEAPOT, join(a.projectsRoot, 'teapot'))
  a.addRepo(project)
  const folder = join(project, '.menagerie/bots/fern')
  write(folder, { 'bot.json': JSON.stringify(manifest), 'SOUL.md': SOUL })
  world.commit(project, 'First blueprint')
  const request: PlanRequest = { kind: 'import-blueprint', repoUrl: TEAPOT, baseRef: 'main', botSlug: 'fern' }
  a.addBot()
  Object.assign(a.overrides, { privateRepoUrl: null })
  await a.apply(request)
  assert.equal(a.read('SOUL.md'), SOUL)
  assert.equal((await a.apply(request)).progress?.message, 'Everything is already up to date.')
  const next = SOUL + 'Check for rain.\n'
  write(folder, { 'SOUL.md': next })
  world.commit(project, 'Revised blueprint')
  world.git(project, 'branch', 'other')
  const other = await a.refused({ ...request, baseRef: 'other' })
  assert.ok(other.conflicts.some(c => c.message.includes('both_added')))
  const revised = { ...request, repoUrl: TEAPOT.slice(0, -4) }
  await a.apply(revised)
  assert.equal(a.read('SOUL.md'), next)
  assert.equal((await a.apply(request)).progress?.message, 'Everything is already up to date.')

  const b = await createMachine(t, world, 'b')
  b.addRepo(world.clone(TEAPOT, join(b.projectsRoot, 'teapot')))
  b.addBot({ 'SOUL.md': SOUL })
  await b.apply(CONNECT)
  await b.apply(saveBot())
  const privateBot = await b.refused(request)
  assert.ok(privateBot.conflicts.some(c => c.message.includes('both_added')))
  assert.equal(b.read('SOUL.md'), SOUL)
})

test('v0.2.1: standalone publish-blueprint works without privateRepoUrl or projectsRoot, protects dirty checkout, excludes memory, blocks secrets, and rejects stale approvals', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  Object.assign(a.overrides, { privateRepoUrl: null })
  // Even if private repo visibility would be public, standalone publish does not use a private repo!
  a.state.visibility = 'public'

  const checkout = world.clone(TEAPOT, join(a.home, 'teapot'))
  a.addRepo(checkout)
  // Make the user's local checkout dirty on a different branch.
  world.git(checkout, 'switch', '--quiet', '-c', 'feature/dirty')
  write(checkout, { 'staged.txt': 'Staged.\n' })
  world.git(checkout, 'add', 'staged.txt')
  write(checkout, { 'README.md': 'Dirty local edit.\n', 'untracked.txt': 'Untracked.\n' })
  const checkoutBefore = fingerprint(checkout)

  a.addBot({
    'SOUL.md': SOUL,
    'MEMORY.md': MEMORY,
    'memory/notes.md': 'Very private note.\n',
    'skills/watering/SKILL.md': 'Water the driest plant first.\n'
  })

  // 1) Status discovers local bot & registered project even when repo === null.
  const status = value(await a.worker.request('status.get'))
  assert.equal(status.repo, null)
  assert.deepEqual(status.localBots, [{ orcaBotId: 'fern-id', name: 'Fern', agent: 'claude', suggestedSlug: 'fern' }])
  assert.deepEqual(status.localProjects, [{
    orcaRepoId: 'teapot', name: 'teapot', path: checkout, repoUrl: TEAPOT, baseRef: 'main'
  }])

  const publishRequest: PlanRequest = {
    kind: 'publish-blueprint',
    projectRepoUrl: TEAPOT,
    baseRef: 'origin/main',
    botSlug: 'fern',
    bot: { orcaBotId: 'fern-id', manifest: { ...manifest, purpose: null }, replaceSettings: false }
  }

  // 2) Secrets in SOUL.md or skills or tools block publish without leaking the secret.
  const secret = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
  a.write({ 'SOUL.md': `Token ${secret}\n` })
  const secretPlan = await a.refused(publishRequest)
  assert.equal(JSON.stringify(secretPlan).includes(secret), false)
  assert.ok(secretPlan.conflicts.some(c => c.message.includes('secret_detected')))
  a.write({ 'SOUL.md': SOUL })

  // 3) Memory-named skill inside blueprint is strictly blocked.
  a.write({ 'skills/watering/MEMORY.md': 'Nope.\n' })
  await a.refused(publishRequest)
  rmSync(join(a.folder, 'skills/watering/MEMORY.md'))

  // 4) Remote base branch moving mid-job fails with plan_stale and pushes nothing.
  const other = world.clone(TEAPOT, join(world.root, 'other-mover'))
  let lsRemotes = 0
  let movedMidJob = false
  a.state.before = request => {
    if (request.args.includes('ls-remote') && request.args.includes(TEAPOT) && ++lsRemotes === 2) {
      movedMidJob = true
      write(other, { 'moved.txt': 'upstream change\n' })
      world.commit(other, 'Move main')
    }
  }
  const staleBase = await a.finish(value(await a.runJob(publishRequest)))
  assert.equal(movedMidJob, true)
  assert.equal(staleBase.status, 'failed')
  assert.equal(staleBase.error?.code, 'plan_stale')
  assert.deepEqual(staleBase.publications, [])
  a.state.before = null

  // 5) Direct publish publishes PR branch via managed clone, leaves dirty checkout untouched,
  //    excludes MEMORY.md / memory/*, writes zero private repo refs, and records PR URL.
  const job = await a.apply(publishRequest)
  assert.equal(job.kind, 'publish-blueprint')
  assert.ok(job.outcome?.warnings.some(w => /MEMORY\.md/.test(w)))
  assert.equal(job.publications.length, 1)
  const { branch, prUrl } = job.publications[0]!
  assert.match(branch, /^menagerie\/fern-[a-z0-9]{6,12}$/)
  assert.equal(prUrl, 'https://github.com/acme/teapot/pull/7')
  assert.deepEqual(
    world.files(TEAPOT, branch).filter(p => p.startsWith('.menagerie/')),
    [
      '.menagerie/bots/fern/SOUL.md',
      '.menagerie/bots/fern/bot.json',
      '.menagerie/bots/fern/skills/watering/SKILL.md',
      '.menagerie/menagerie.json'
    ]
  )
  const publishedManifest = parseBotManifest(JSON.parse(world.show(TEAPOT, '.menagerie/bots/fern/bot.json', branch)))
  assert.ok(publishedManifest.ok)
  assert.equal(publishedManifest.value.purpose, PURPOSE)
  assert.equal(world.refs(PRIVATE), '')
  assert.deepEqual(fingerprint(checkout), checkoutBefore)

  // 6) Merge the PR; an unrelated bot trying to publish under slug "fern" is blocked, while Fern updates cleanly!
  world.git(other, 'fetch', 'origin')
  world.git(other, 'merge', '--quiet', '--no-ff', '-m', 'Merge Fern blueprint', 'origin/' + branch)
  world.git(other, 'push', '--quiet', 'origin', 'HEAD:main')

  a.addBot({ 'SOUL.md': SOUL }, { id: 'sage-id', name: 'Sage', agent: 'claude' })
  const unrelatedConflict = await a.refused({
    kind: 'publish-blueprint',
    projectRepoUrl: TEAPOT,
    baseRef: 'main',
    botSlug: 'fern',
    bot: { orcaBotId: 'sage-id', manifest: { ...manifest, name: 'Sage', purpose: null }, replaceSettings: false }
  })
  assert.ok(unrelatedConflict.conflicts.some(c => /Fern.*Sage/.test(c.message)))

  a.write({ 'SOUL.md': SOUL + 'Check humidity too.\n' })
  const secondJob = await a.apply(publishRequest)
  assert.ok(secondJob.outcome?.warnings.some(w => /already exists/.test(w)))
  assert.equal(
    world.show(TEAPOT, '.menagerie/bots/fern/SOUL.md', secondJob.publications[0]!.branch),
    SOUL + 'Check humidity too.\n'
  )
  assert.deepEqual(fingerprint(checkout), checkoutBefore)
})

test('v0.2.1: save blocks unrelated bot slug collisions (including destination switches) and preserves recreated same-name bots', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  a.addRepo(world.clone(TEAPOT, join(a.projectsRoot, 'teapot')))
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY })
  await a.apply(CONNECT)
  await a.apply(saveBot())

  // Add unrelated local bot "Sage" with identical SOUL.md.
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY }, { id: 'sage-id', name: 'Sage', agent: 'claude' })
  const privateCollision = await a.refused({
    kind: 'save',
    projects: [],
    bots: [{
      slug: 'fern',
      orcaBotId: 'sage-id',
      source: { kind: 'private' },
      manifest: { ...manifest, name: 'Sage', purpose: null }
    }]
  })
  assert.ok(privateCollision.conflicts.some(c => /Slug "fern".*"Fern".*"Sage"/.test(c.message)))

  // Switching private -> workspace on taken slug "fern" by unrelated bot "Sage" is also blocked.
  const switchCollision = await a.refused({
    kind: 'save',
    projects: [{ slug: 'teapot', orcaRepoId: 'teapot' }],
    bots: [{
      slug: 'fern',
      orcaBotId: 'sage-id',
      source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/fern' },
      manifest: { ...manifest, name: 'Sage', purpose: null }
    }]
  })
  assert.ok(switchCollision.conflicts.some(c => /Slug "fern".*"Fern".*"Sage"/.test(c.message)))

  // Recreated same-name bot (B2: fresh machine with no localState and new orcaBotId, same name "Fern") still succeeds!
  const b = await createMachine(t, world, 'b')
  b.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': '- Recreated bot fact\n' }, { id: 'fern-recreated', name: 'Fern', agent: 'claude' })
  await b.apply(CONNECT)
  await b.apply({
    kind: 'save',
    projects: [],
    bots: [{ slug: 'fern', orcaBotId: 'fern-recreated', source: { kind: 'private' }, manifest: null }]
  })
  assert.match(world.show(PRIVATE, 'bots/fern/MEMORY.md'), /Recreated bot fact/)
})

test('v0.2.1: restore blocks duplicate/ambiguous bots, missing agents/models, and leaves files byte-identical if setBotLaunch fails', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  const b = await createMachine(t, world, 'b')
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY })
  await a.apply(CONNECT)
  await a.apply(saveBot())

  // 1) Missing agent blocks restore preview naming the agent.
  await b.apply(CONNECT)
  b.state.availableAgents = [
    { agent: 'codex', models: [{ id: 'gpt-5-codex' }] },
    { agent: 'copilot', models: [], error: 'No models returned' }
  ]
  const noClaude = await b.refused(RESTORE)
  assert.ok(noClaude.conflicts.some(c => /Agent "claude".*"Fern"/.test(c.message)))

  // 2) Unavailable model blocks restore preview naming model and agent.
  b.state.availableAgents.push({ agent: 'claude', models: [{ id: 'claude-opus-5-6' }] })
  const wrongModel = await b.refused(RESTORE)
  assert.ok(wrongModel.conflicts.some(c => /Model "example-model-1".*agent "claude".*"Fern"/.test(c.message)))

  // 3) Ambiguous multiple local bots with the same display name block restore.
  b.state.availableAgents = [{ agent: 'claude', models: [{ id: 'example-model-1' }] }]
  b.addBot({ 'SOUL.md': PURPOSE + '\n' }, { id: 'fern-1', name: 'Fern', agent: 'claude' })
  b.addBot({ 'SOUL.md': PURPOSE + '\n' }, { id: 'fern-2', name: 'fern', agent: 'claude' })
  const ambiguous = await b.refused(RESTORE)
  assert.ok(ambiguous.conflicts.some(c => /Multiple local Orca bots/.test(c.message)))

  // 4) Single local bot, but setBotLaunch fails at apply time -> local bot files stay byte-identical!
  b.orca.bots = b.orca.bots.filter(bot => bot.id === 'fern-1')
  const fernDir = join(b.botsRoot, 'local-fern-1')
  const beforeFiles = fingerprint(fernDir)
  b.state.failSet = true
  const failedJob = await b.finish(value(await b.runJob(RESTORE)))
  assert.equal(failedJob.status, 'failed')
  assert.equal(failedJob.error?.code, 'orca_cli_failed')
  assert.match(failedJob.error!.message, /agent "claude".*model "example-model-1"/)
  assert.deepEqual(fingerprint(fernDir), beforeFiles)

  // 5) Once setBotLaunch succeeds, restore completes cleanly.
  b.state.failSet = false
  await b.apply(RESTORE)
  assert.equal(readFileSync(join(fernDir, 'SOUL.md'), 'utf8'), SOUL)
  assert.equal(readFileSync(join(fernDir, 'MEMORY.md'), 'utf8'), MEMORY)

  // 6) Two saved bots with the same display name in the backup are blocked on restore.
  const other = world.clone(PRIVATE, join(world.root, 'dup-edit'))
  write(other, {
    'bots/fern-two/binding.json': JSON.stringify({ schemaVersion: 1, slug: 'fern-two', source: { kind: 'private' } }),
    'bots/fern-two/blueprint/bot.json': JSON.stringify({ ...manifest, slug: 'fern-two', name: 'fern' }),
    'bots/fern-two/blueprint/SOUL.md': 'Second fern.\n'
  })
  world.commit(other, 'Add duplicate display name bot')
  const dupRestore = await b.refused({ kind: 'restore', projectSlugs: [], botSlugs: ['fern', 'fern-two'] })
  assert.ok(dupRestore.conflicts.length > 0)
})

test('v0.2.1 review E2E: cross-project workspace slug switch (Otto -> Sage) is blocked with zero memory mix, and sequential same-name imports are blocked', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  const b = await createMachine(t, world, 'b')

  // Machine A saves workspace bot "otto" on teapot with private memory "- Old bot memory".
  const teapotA = world.clone(TEAPOT, join(a.projectsRoot, 'teapot'))
  a.addRepo(teapotA)
  a.addBot({ 'SOUL.md': 'Otto instructions.\n', 'MEMORY.md': '- Old bot memory\n' }, { id: 'otto-a', name: 'Otto', agent: 'codex' })
  await a.apply(CONNECT)
  const firstPub = (await a.apply({
    kind: 'save',
    projects: [{ slug: 'teapot', orcaRepoId: 'teapot' }],
    bots: [{
      slug: 'otto',
      orcaBotId: 'otto-a',
      source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/otto' },
      manifest: { ...manifest, slug: 'otto', name: 'Otto', agent: 'codex', model: null, effort: null, tools: [] }
    }]
  })).publications[0]!
  // Merge Otto's blueprint into teapot main.
  const merger = world.clone(TEAPOT, join(world.root, 'merger'))
  world.git(merger, 'merge', '--quiet', '--no-ff', '-m', 'Merge Otto', 'origin/' + firstPub.branch)
  world.git(merger, 'push', '--quiet', 'origin', 'HEAD:main')

  // Put an unrelated bot "Sage" at .menagerie/bots/otto in moon-garden!
  const gardenSeed = world.clone(GARDEN, join(world.root, 'garden-seed'))
  write(gardenSeed, {
    '.menagerie/bots/otto/bot.json': JSON.stringify({
      ...manifest, slug: 'otto', name: 'Sage', agent: 'codex', model: null, effort: null, tools: []
    }),
    '.menagerie/bots/otto/SOUL.md': 'Sage instructions.\n'
  })
  world.commit(gardenSeed, 'Add Sage under otto slug')

  // Machine B (fresh, no live ID for Otto) tries to save local bot "Sage" under slug "otto" targeting moon-garden.
  const gardenB = world.clone(GARDEN, join(b.projectsRoot, 'moon-garden'))
  b.addRepo(gardenB)
  b.addBot({ 'SOUL.md': 'Sage instructions.\n', 'MEMORY.md': '- Sage memory\n' }, { id: 'sage-b', name: 'Sage', agent: 'codex' })
  await b.apply(CONNECT)
  const beforePrivateMemory = world.show(PRIVATE, 'bots/otto/MEMORY.md')
  const blocked = await b.refused({
    kind: 'save',
    projects: [{ slug: 'moon-garden', orcaRepoId: 'moon-garden' }],
    bots: [{
      slug: 'otto',
      orcaBotId: 'sage-b',
      source: { kind: 'workspace', projectSlug: 'moon-garden', path: '.menagerie/bots/otto' },
      manifest: { ...manifest, slug: 'otto', name: 'Sage', agent: 'codex', model: null, effort: null, tools: [] }
    }]
  })
  assert.ok(blocked.conflicts.some(c => /Slug "otto".*"Otto".*"Sage"/.test(c.message)), JSON.stringify(blocked.conflicts))
  assert.equal(world.show(PRIVATE, 'bots/otto/MEMORY.md'), beforePrivateMemory)

  // Sequential same-name imports: project has both fern-a ("Fern") and fern-b ("Fern").
  const c = await createMachine(t, world, 'c')
  Object.assign(c.overrides, { privateRepoUrl: null })
  const teapotC = world.clone(TEAPOT, join(c.home, 'teapot'))
  c.addRepo(teapotC)
  write(teapotC, {
    '.menagerie/bots/fern-a/bot.json': JSON.stringify({ ...manifest, slug: 'fern-a', name: 'Fern', model: null, effort: null, tools: [] }),
    '.menagerie/bots/fern-a/SOUL.md': 'Fern A instructions.\n',
    '.menagerie/bots/fern-b/bot.json': JSON.stringify({ ...manifest, slug: 'fern-b', name: 'Fern', model: null, effort: null, tools: [] }),
    '.menagerie/bots/fern-b/SOUL.md': 'Fern A instructions.\n'
  })
  world.commit(teapotC, 'Add two same-name blueprints')
  const fernFolder = c.addBot({ 'SOUL.md': PURPOSE + '\n' }, { id: 'fern-c', name: 'Fern', agent: 'claude' })
  await c.apply({ kind: 'import-blueprint', repoUrl: TEAPOT, baseRef: 'main', botSlug: 'fern-a' })
  assert.equal(readFileSync(join(fernFolder, 'SOUL.md'), 'utf8'), 'Fern A instructions.\n')
  const beforeSecondImport = fingerprint(fernFolder)
  const seqBlocked = await c.refused({ kind: 'import-blueprint', repoUrl: TEAPOT, baseRef: 'main', botSlug: 'fern-b' })
  assert.ok(seqBlocked.conflicts.some(item => /fern-a.*fern-b/.test(item.message)), JSON.stringify(seqBlocked.conflicts))
  assert.deepEqual(fingerprint(fernFolder), beforeSecondImport)

  // Branch-switch case: "main" imported "otto" onto local Otto, then importing a different slug
  // "otto-alt" targeting local Otto from branch "other" must still emit a blocking conflict!
  const ottoFolder = c.addBot({ 'SOUL.md': PURPOSE + '\n' }, { id: 'otto-c', name: 'Otto', agent: 'codex' })
  write(teapotC, {
    '.menagerie/bots/otto/bot.json': JSON.stringify({ ...manifest, slug: 'otto', name: 'Otto', agent: 'codex', model: null, effort: null, tools: [] }),
    '.menagerie/bots/otto/SOUL.md': 'Otto on main.\n'
  })
  world.commit(teapotC, 'Add Otto on main')
  world.git(teapotC, 'checkout', '-b', 'other')
  write(teapotC, {
    '.menagerie/bots/otto-alt/bot.json': JSON.stringify({ ...manifest, slug: 'otto-alt', name: 'Otto', agent: 'codex', model: null, effort: null, tools: [] }),
    '.menagerie/bots/otto-alt/SOUL.md': 'Otto alt on other.\n'
  })
  world.git(teapotC, 'add', '--all')
  world.git(teapotC, 'commit', '--quiet', '-m', 'Add otto-alt on other')
  world.git(teapotC, 'checkout', 'main')

  // Also prove file-only import succeeds cleanly when availableAgents is empty.
  c.state.availableAgents = []
  const ottoImport: PlanRequest = { kind: 'import-blueprint', repoUrl: TEAPOT, baseRef: 'main', botSlug: 'otto' }
  const ottoJob = await c.apply(ottoImport)
  assert.equal(ottoJob.status, 'succeeded', JSON.stringify(ottoJob))
  assert.equal(readFileSync(join(ottoFolder, 'SOUL.md'), 'utf8'), 'Otto on main.\n')

  const beforeBranchSwitch = fingerprint(ottoFolder)
  const crossBranchBlocked = await c.refused({ kind: 'import-blueprint', repoUrl: TEAPOT, baseRef: 'other', botSlug: 'otto-alt' })
  assert.equal(crossBranchBlocked.actions.length, 0)
  assert.ok(crossBranchBlocked.conflicts.some(item => /otto.*otto-alt/.test(item.message)), JSON.stringify(crossBranchBlocked.conflicts))
  assert.deepEqual(fingerprint(ottoFolder), beforeBranchSwitch)
})

test('v0.2.1: an import saved by v0.2.0 still owns its bot when another branch is imported', async t => {
  const world = createWorld(t)
  // v0.2.0 kept one record per project and branch, under a hashed key and with no list of them.
  const legacyKey = 'host-' + createHash('sha256')
    .update(JSON.stringify(['import', 'github.com/acme/teapot', 'main'])).digest('hex')
  const legacy = { [legacyKey]: {
    localState: { schemaVersion: 1, projects: [], lastSyncedCommit: null, lastSyncedAt: null,
      bots: [{ slug: 'otto', orcaBotId: 'otto-id', syncedDigest: null }] },
    pendingBlueprints: {}, baseBotManifests: {}
  } }
  const c = await createMachine(t, world, 'c', { earlier: { bots: [], repos: [], storage: structuredClone(legacy),
    data: join(world.root, 'c', 'data') } })
  Object.assign(c.overrides, { privateRepoUrl: null })
  const folder = c.addBot({ 'SOUL.md': 'Otto on main.\n' }, { id: 'otto-id', name: 'Otto', agent: 'codex' })
  const teapot = world.clone(TEAPOT, join(c.home, 'teapot'))
  c.addRepo(teapot)
  const otto = (slug: string) => ({
    [`.menagerie/bots/${slug}/bot.json`]: JSON.stringify({ ...manifest, slug, name: 'Otto', agent: 'codex', model: null, effort: null, tools: [] }),
    [`.menagerie/bots/${slug}/SOUL.md`]: 'Otto on main.\n'
  })
  world.git(teapot, 'checkout', '--quiet', '-b', 'other')
  write(teapot, { ...otto('otto'), ...otto('otto-alt') })
  world.git(teapot, 'add', '--all')
  world.git(teapot, 'commit', '--quiet', '-m', 'Share Otto twice')

  const before = fingerprint(folder)
  const blocked = await c.refused({ kind: 'import-blueprint', repoUrl: TEAPOT, baseRef: 'other', botSlug: 'otto-alt' })
  assert.equal(blocked.actions.length, 0)
  assert.ok(blocked.conflicts.some(item => /"otto".*"otto-alt"/.test(item.message)), JSON.stringify(blocked.conflicts))
  assert.deepEqual(fingerprint(folder), before)

  // The bot's own short name is still welcome, and the record of the other branch stays as it was.
  await c.apply({ kind: 'import-blueprint', repoUrl: TEAPOT, baseRef: 'other', botSlug: 'otto' })
  assert.deepEqual(c.host.data().storage[legacyKey], legacy[legacyKey])
})

test('v0.3.0: a single-bot save leaves other saved bots and projects in the private backup byte-identical', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  a.addRepo(world.clone(TEAPOT, join(a.projectsRoot, 'teapot')))
  a.addRepo(world.clone(GARDEN, join(a.projectsRoot, 'moon-garden')))
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY, 'memory/plants/cactus.md': 'Once a month.\n' })
  const sageFolder = a.addBot(
    { 'SOUL.md': 'Tends the herbs.\n', 'MEMORY.md': '- Basil likes warmth\n', 'skills/trim/SKILL.md': 'Trim weekly.\n' },
    { id: 'sage-id', name: 'Sage', agent: 'codex' }
  )
  const sageManifest: BotManifest = {
    schemaVersion: 1, slug: 'sage', name: 'Sage', purpose: 'Tends the herbs.', agent: 'codex',
    model: null, effort: null, codeWork: null, questions: null, tools: []
  }

  await a.apply(CONNECT)
  await a.apply({
    kind: 'save',
    projects: [
      { slug: 'teapot', orcaRepoId: 'teapot' },
      { slug: 'moon-garden', orcaRepoId: 'moon-garden' }
    ],
    bots: [
      { slug: 'fern', orcaBotId: 'fern-id', manifest, source: { kind: 'private' } },
      { slug: 'sage', orcaBotId: 'sage-id', manifest: sageManifest, source: { kind: 'private' } }
    ]
  })

  const sageTreeBefore = world.git(world.bare(PRIVATE), 'rev-parse', 'main:bots/sage')
  const projectsTreeBefore = world.git(world.bare(PRIVATE), 'rev-parse', 'main:projects')

  // Edit both bots locally, then run a single-bot save for Fern only (projects: []).
  const updatedSoul = SOUL + 'Check the soil moisture twice.\n'
  const updatedMemory = MEMORY + '- The fern likes mist\n'
  a.write({ 'SOUL.md': updatedSoul, 'MEMORY.md': updatedMemory })
  write(sageFolder, { 'SOUL.md': 'Unsaved local edit to Sage.\n', 'MEMORY.md': '- Unsaved herb note\n' })

  await a.apply(saveBot(null))

  assert.equal(world.show(PRIVATE, 'bots/fern/blueprint/SOUL.md'), updatedSoul)
  assert.equal(world.show(PRIVATE, 'bots/fern/MEMORY.md'), updatedMemory)
  assert.equal(world.git(world.bare(PRIVATE), 'rev-parse', 'main:bots/sage'), sageTreeBefore)
  assert.equal(world.git(world.bare(PRIVATE), 'rev-parse', 'main:projects'), projectsTreeBefore)
  assert.equal(world.show(PRIVATE, 'bots/sage/blueprint/SOUL.md'), 'Tends the herbs.\n')
  assert.equal(world.show(PRIVATE, 'bots/sage/MEMORY.md'), '- Basil likes warmth\n')
  assert.ok(world.files(PRIVATE).includes('projects/teapot.json'))
  assert.ok(world.files(PRIVATE).includes('projects/moon-garden.json'))
})

test('v0.3.0: a single-bot save safely recreates a missing menagerie.json on a recoverable empty backup after approval', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  a.addBot({ 'SOUL.md': SOUL, 'MEMORY.md': MEMORY })
  await a.apply(CONNECT)
  await a.apply(saveBot())

  // Simulate deleting trial data while keeping only Menagerie's original .gitignore and .gitattributes.
  const trial = world.clone(PRIVATE, join(world.root, 'trial-cleanup'))
  world.git(trial, 'rm', '-r', 'bots', 'menagerie.json')
  world.git(trial, 'commit', '--quiet', '-m', 'Remove trial backup files')
  world.git(trial, 'push', '--quiet', 'origin', 'HEAD:main')
  const deletedRef = world.git(world.bare(PRIVATE), 'rev-parse', 'main')
  assert.equal(world.files(PRIVATE).includes('menagerie.json'), false)

  const status = value(await a.worker.request('status.get'))
  assert.deepEqual(status.configIssues, [])
  assert.equal(world.git(world.bare(PRIVATE), 'rev-parse', 'main'), deletedRef)

  const job = await a.apply(saveBot())
  assert.equal(job.status, 'succeeded', JSON.stringify(job))
  assert.deepEqual(JSON.parse(world.show(PRIVATE, 'menagerie.json')), { schemaVersion: 1, kind: 'menagerie' })
  assert.equal(world.show(PRIVATE, 'bots/fern/blueprint/SOUL.md'), SOUL)
  assert.equal(world.show(PRIVATE, 'bots/fern/MEMORY.md'), MEMORY)
  assert.equal((await a.apply(saveBot(null))).progress?.message, 'Everything is already up to date.')
})

test('Connect adds a visible clone to a previously connected empty backup', async t => {
  const world = createWorld(t)
  const a = await createMachine(t, world, 'a')
  await a.apply(CONNECT)
  a.overrides.backupParentDir = join(a.home, 'visible')
  await a.apply(CONNECT)
  assert.equal(world.git(join(a.home, 'visible', 'private'), 'config', '--get', 'remote.origin.url'), PRIVATE)
  assert.equal(value(await a.worker.request('status.get')).backupFolder?.state, 'up_to_date')
  assert.equal(world.refs(PRIVATE), '')
})

test('private overwrite replaces only the selected bot and establishes a new merge base', async t => {
  const { world, a, b } = await createPair(t)
  const bare = world.bare(PRIVATE)
  const bot = { slug: 'fern', orcaBotId: 'fern-id', manifest: null, source: { kind: 'private' as const } }
  a.addRepo(world.clone(TEAPOT, join(a.projectsRoot, 'teapot')))
  a.addBot({ 'SOUL.md': 'Leave me alone.\n' }, { id: 'otto-id', name: 'Otto' })
  a.write({ 'SOUL.md': 'Remote instructions.\n', 'MEMORY.md': '- Remote only\n',
    'memory/shared.md': 'Remote note.\n', 'skills/shared/SKILL.md': 'Remote skill.\n',
    'memory/extra.md': 'Extra note.\n', 'skills/extra/SKILL.md': 'Extra skill.\n' })
  await a.apply({ kind: 'save', projects: [{ slug: 'teapot', orcaRepoId: 'teapot' }],
    bots: [bot, { ...bot, slug: 'otto', orcaBotId: 'otto-id', manifest: { ...manifest, slug: 'otto', name: 'Otto' } }] })
  const before = world.git(bare, 'rev-parse', 'main')
  b.write({ 'SOUL.md': 'My instructions.\n', 'MEMORY.md': '- Local only\n',
    'memory/shared.md': 'My note.\n', 'skills/shared/SKILL.md': 'My skill.\n' })
  const { conflicts } = await b.refused(saveBot(null))
  for (const file of ['SOUL.md', 'memory/shared.md', 'skills/shared/SKILL.md']) {
    assert.ok(conflicts.some(issue => issue.path.endsWith(file)), JSON.stringify(conflicts))
  }
  assert.equal(world.git(bare, 'rev-parse', 'main'), before)
  const job = await b.apply({ kind: 'save', projects: [], bots: [{ ...bot, overwrite: true }] })
  assert.match(job.outcome!.warnings.join(' '), /Overwriting.*fern/)
  assert.equal(world.git(bare, 'diff', '--name-only', before, 'main', '--', ':(exclude)bots/fern/**'), '')
  const show = (path: string) => world.show(PRIVATE, 'bots/fern/' + path)
  assert.deepEqual(JSON.parse(show('blueprint/bot.json')), manifest)
  assert.equal(show('blueprint/SOUL.md'), 'My instructions.\n')
  assert.equal(show('blueprint/skills/shared/SKILL.md'), 'My skill.\n')
  assert.equal(show('MEMORY.md'), '- Local only\n')
  assert.equal(show('memory/shared.md'), 'My note.\n')
  assert.ok(!world.files(PRIVATE).some(path => path.includes('/extra')))
  b.write({ 'SOUL.md': 'Next edit.\n' })
  await b.apply(saveBot(null))
  assert.equal(show('blueprint/SOUL.md'), 'Next edit.\n')
})

const STARTER_MEMORY = '# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n'
/** Exactly what Orca 1.4.329 puts in a new bot's folder. */
const starter = (name: string) => ({
  'SOUL.md': `# ${name}\n\nDescribe ${name} here: what it is for, how it talks, and what it must never do.\n`,
  'MEMORY.md': STARTER_MEMORY
})
const forgotten = (calls: string[][]) => calls.filter(args => args[2] === 'forget').map(args => args[args.indexOf('--fact') + 1])

test('v0.6.0: a bot made again in Orca is restored in one click', async t => {
  const { world, a, b } = await createPair(t)
  a.write({ 'MEMORY.md': STARTER_MEMORY + '\n' + MEMORY })
  await a.apply(saveBot(null))
  // The user deletes the bot, then makes it again in lowercase. It has a new ID and folder.
  rmSync(b.folder, { recursive: true })
  b.orca.bots = []
  const folder = b.addBot(starter('fern'), { id: 'new-id', name: 'fern' })
  b.focus.path = folder
  const job = await b.applyForBot(RESTORE, 'new-id')
  assert.deepEqual(job.outcome?.problems, [])
  assert.equal(readFileSync(join(folder, 'SOUL.md'), 'utf8'), SOUL)
  assert.equal(readFileSync(join(folder, 'MEMORY.md'), 'utf8'), STARTER_MEMORY + '\n' + MEMORY)
  assert.deepEqual(forgotten(b.orca.calls), [])
  assert.equal((await b.applyForBot(RESTORE, 'new-id')).progress?.message, 'Everything is already up to date.')

  // The new bot now has a merge base, so its next edit saves cleanly.
  write(folder, { 'SOUL.md': 'Next edit.\n' })
  await b.apply({ kind: 'save', projects: [], bots: [
    { slug: 'fern', orcaBotId: 'new-id', manifest: null, source: { kind: 'private' } }
  ] })
  assert.equal(world.show(PRIVATE, 'bots/fern/blueprint/SOUL.md'), 'Next edit.\n')
})

test('v0.6.0: restore overwrite replaces only the open bot, keeps the originals and sets a new merge base', async t => {
  const { world, a, b } = await createPair(t)
  a.write({ 'SOUL.md': 'Backup instructions.\n', 'memory/shared.md': 'Backup note.\n', 'skills/shared/SKILL.md': 'Backup skill.\n' })
  await a.apply(saveBot(null))
  const before = world.refs(PRIVATE)
  const mine = {
    'SOUL.md': 'My instructions.\n', 'MEMORY.md': STARTER_MEMORY + '\n- The cactus likes sun\n- Local only\n',
    'memory/shared.md': 'My note.\n', 'memory/extra.md': 'Extra note.\n',
    'skills/shared/SKILL.md': 'My skill.\n', 'skills/extra/SKILL.md': 'Extra skill.\n'
  }
  b.write(mine)
  const otto = b.addBot({ 'SOUL.md': 'Leave me alone.\n', 'MEMORY.md': '- Mine\n' }, { id: 'otto-id', name: 'Otto' })
  const peer = fingerprint(otto)
  const blocked = await b.refused(RESTORE)
  for (const file of ['SOUL.md', 'memory/shared.md', 'skills/shared/SKILL.md']) {
    assert.ok(blocked.conflicts.some(issue => issue.path.endsWith(file)), JSON.stringify(blocked.conflicts))
  }
  assert.equal(b.read('SOUL.md'), mine['SOUL.md'])

  const earlier = new Set(readdirSync(join(b.userData, 'backups')))
  b.orca.calls.length = 0
  const overwrite: PlanRequest = { ...RESTORE, overwrite: true } as PlanRequest
  const job = await b.applyForBot(overwrite, 'fern-id')
  assert.match(job.outcome!.warnings.join(' '), /Replacing.*"fern"/)
  assert.equal(b.read('SOUL.md'), 'Backup instructions.\n')
  assert.equal(b.read('MEMORY.md'), MEMORY)
  assert.equal(b.read('memory/shared.md'), 'Backup note.\n')
  assert.equal(b.read('skills/shared/SKILL.md'), 'Backup skill.\n')
  for (const path of ['memory/extra.md', 'skills/extra/SKILL.md']) assert.equal(existsSync(join(b.folder, path)), false)
  assert.deepEqual(forgotten(b.orca.calls), ['Local only'])
  const [saved, ...others] = readdirSync(join(b.userData, 'backups')).filter(name => !earlier.has(name))
  assert.deepEqual(others, [])
  for (const [path, text] of Object.entries(mine)) {
    assert.equal(readFileSync(join(b.userData, 'backups', saved, path), 'utf8'), text)
  }
  assert.deepEqual(fingerprint(otto), peer)
  assert.equal(world.refs(PRIVATE), before)

  // Both copies make the same edit. Overwriting writes nothing, but adopts the base for the next save.
  a.write({ 'SOUL.md': 'Same edit.\n' })
  await a.apply(saveBot(null))
  b.write({ 'SOUL.md': 'Same edit.\n' })
  const files = fingerprint(b.folder)
  await b.applyForBot(overwrite, 'fern-id')
  assert.deepEqual(fingerprint(b.folder), files)
  b.write({ 'SOUL.md': 'Next edit.\n' })
  await b.apply(saveBot(null))
  assert.equal(world.show(PRIVATE, 'bots/fern/blueprint/SOUL.md'), 'Next edit.\n')
})
