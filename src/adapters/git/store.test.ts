import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { BotBlueprint, MenagerieError, PrivateConfig, ValidationResult, WorkspacePublication } from '../../core/model.ts'
import { cloneProject, inspectCheckout } from './projects.ts'
import { createProcessRunner } from './runner.ts'
import type { ExecRequest, ProcessRunner } from './runner.ts'
import { createConfigStore } from './store.ts'

const NONE = { signal: null, onSpawn: null }
const PRIVATE_URL = 'https://git.example.com/me/private.git'
const PROJECT_URL = 'https://git.example.com/acme/teapot.git'
const GITHUB_URL = 'git@github.com:acme/teapot.git'
// Put together here so that no scanner takes this file for a leak.
const TOKEN = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
const FIXTURES = fileURLToPath(new URL('../../../test/fixtures/', import.meta.url))
const PROMPT = {
  exitCode: 128,
  stdout: '',
  stderr: "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled\n"
}

type Answer = { exitCode: number; stdout: string; stderr: string }

function setup(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'menagerie-git-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const remotes = join(temp, 'remotes')
  // The accepted https:// and SSH addresses lead to bare repositories on this disk.
  const settings = join(temp, 'gitconfig')
  writeFileSync(
    settings,
    `[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[url "${remotes.replaceAll('\\', '/')}/"]\n\tinsteadOf = https://git.example.com/\n\tinsteadOf = git@github.com:\n`
  )
  // Windows needs its own variables. Inherited GIT_ ones could point these commands at a real repository.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
    HOME: temp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: settings,
    GIT_TERMINAL_PROMPT: '0'
  }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const bare = (url: string) => join(remotes, url.replace(/^(?:https:\/\/git\.example\.com\/|git@github\.com:)/, ''))
  for (const url of [PRIVATE_URL, PROJECT_URL]) {
    mkdirSync(bare(url), { recursive: true })
    git(bare(url), 'init', '-q', '--bare')
  }

  const state = {
    visibility: PROMPT as Answer,
    gh: { exitCode: 1, stdout: '', stderr: '' } as Answer,
    confirmed: true,
    requests: [] as ExecRequest[],
    before: null as ((request: ExecRequest) => void) | null
  }
  const real = createProcessRunner()
  const exec: ProcessRunner['exec'] = async (request, options) => {
    state.requests.push(request)
    state.before?.(request)
    const fake = request.command === 'gh' ? state.gh : request.env.HOME === '/dev/null' ? state.visibility : null
    if (fake) return { ...fake, stdout: Buffer.from(fake.stdout) }
    return real.exec({ ...request, env: { GIT_CONFIG_GLOBAL: settings, ...request.env } }, options)
  }
  const runner: ProcessRunner = {
    exec,
    run: async (request, options) => {
      const result = await exec(request, options)
      return { ...result, stdout: result.stdout.toString('utf8') }
    }
  }
  const makeStore = (name: string) =>
    createConfigStore({
      managedReposDir: join(temp, name),
      runner,
      clock: { now: () => 1 },
      isConfirmedPrivate: () => state.confirmed
    })
  /** An ordinary clone, as another person or computer would have. */
  const clone = (url: string, name: string) => {
    const dir = join(temp, name)
    git(temp, 'clone', '-q', url, dir)
    return dir
  }
  const commitFiles = (dir: string, files: Record<string, string>, message = 'change') => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
    git(dir, 'add', '-A', '-f')
    git(dir, 'commit', '-q', '-m', message)
    git(dir, 'push', '-q', 'origin', 'HEAD:main')
    return git(dir, 'rev-parse', 'HEAD')
  }
  /**
   * Commits a link without making one on disk, which Windows may not allow. Use it last: the link is
   * missing from the folder, so `commitFiles` would remove it again.
   */
  const commitLink = (dir: string, path: string, target: string) => {
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, env, encoding: 'utf8', input: target }).trim()
    git(dir, 'update-index', '--add', '--cacheinfo', `120000,${oid},${path}`)
    git(dir, 'commit', '-q', '-m', 'link')
    git(dir, 'push', '-q', 'origin', 'HEAD:main')
    return git(dir, 'rev-parse', 'HEAD')
  }
  const refs = (url: string) => git(bare(url), 'for-each-ref', '--format=%(refname) %(objectname)')
  const pushes = () => state.requests.filter(({ args }) => args.includes('push'))
  return { temp, state, runner, git, bare, clone, commitFiles, commitLink, refs, pushes, makeStore, store: makeStore('managed') }
}

function value<T>(result: ValidationResult<T> | null): T {
  assert.ok(result?.ok, JSON.stringify(result))
  return result.value
}

const blueprint = (slug: string, overrides: Partial<BotBlueprint> = {}): BotBlueprint => ({
  manifest: {
    schemaVersion: 1,
    slug,
    name: 'Fern',
    purpose: 'Waters the imaginary plants.',
    agent: 'claude',
    model: null,
    effort: null,
    codeWork: null,
    questions: null,
    tools: []
  },
  soul: 'Waters plants.\n',
  skills: [
    { path: 'skills/water/SKILL.md', encoding: 'utf8', content: 'Water it.\n', executable: false },
    { path: 'skills/water/pump.bin', encoding: 'base64', content: '/wAKDQ==', executable: false },
    { path: 'skills/water/run ☾.sh', encoding: 'utf8', content: 'echo hi\n', executable: true }
  ],
  ...overrides
})

const config = (memory = 'Likes rain.\n', bot = blueprint('fern')): PrivateConfig => ({
  manifest: { schemaVersion: 1, kind: 'menagerie' },
  projects: [
    { schemaVersion: 1, slug: 'teapot', name: 'Teapot', repoUrl: PROJECT_URL, baseRef: null, directory: 'teapot' }
  ],
  bots: [
    {
      binding: { schemaVersion: 1, slug: 'fern', source: { kind: 'private' } },
      blueprint: bot,
      memory: {
        index: memory,
        files: [{ path: 'memory/cactus.md', encoding: 'utf8', content: 'Dry.\n', executable: false }]
      }
    }
  ]
})

/** Rejects with this code, and without the token anywhere in the error. */
const refuses = (promise: Promise<unknown>, code: string, message = /./) =>
  assert.rejects(promise, (error: MenagerieError) => {
    assert.equal(error.code, code, error.message)
    assert.match(error.message, message)
    assert.ok(!`${error.message}${error.stack}${JSON.stringify(error)}`.includes(TOKEN.slice(4, 16)))
    return true
  })

/** Every path below `dir` with its kind, permissions, times and bytes. */
function snapshot(dir: string, path = ''): string[] {
  const at = join(dir, path)
  const stat = lstatSync(at)
  const line = `${path} ${stat.mode} ${stat.mtimeMs} ${stat.ino}`
  return stat.isDirectory()
    ? [line, ...readdirSync(at).sort().flatMap((name) => snapshot(dir, join(path, name)))]
    : [`${line} ${stat.isFile() ? readFileSync(at, 'base64') : ''}`]
}

// --- Private repository -------------------------------------------------------------------------

test('starts, saves, fetches and reads back a private repository', async (t) => {
  const { temp, store, makeStore, git, bare, state, pushes, refs } = setup(t)
  assert.equal(await store.status(), null)
  await refuses(store.pull(NONE), 'not_configured')

  const empty = await store.connect(PRIVATE_URL, NONE)
  assert.deepEqual({ ...empty, path: '' }, { path: '', headCommit: null, ahead: 0, behind: 0, dirty: true })
  assert.deepEqual(value(await store.read()).bots, [])
  assert.equal(refs(PRIVATE_URL), '')
  const first = await store.publish('Start', NONE)
  assert.deepEqual(await store.status(), { ...empty, headCommit: first.commit, dirty: false })

  const { changedPaths } = await store.write(config())
  assert.ok(changedPaths.includes('bots/fern/MEMORY.md') && changedPaths.includes('projects/teapot.json'))
  assert.equal((await store.status())?.dirty, true)
  // Asking again must not hide what still has to be saved.
  assert.deepEqual(await store.write(config()), { changedPaths })
  assert.deepEqual(value(await store.read()), config())
  const second = await store.publish('Save Fern', NONE)
  assert.deepEqual(await store.publish('Nothing new', NONE), second)

  const remote = bare(PRIVATE_URL)
  assert.equal(git(remote, 'rev-parse', 'main'), second.commit)
  assert.equal(git(remote, 'rev-parse', 'main^'), first.commit)
  assert.equal(git(remote, 'log', '-1', '--format=%an <%ae> %s'), 'Test User <test@example.com> Save Fern')
  assert.equal(git(remote, 'show', 'main:.gitattributes'), '* text=auto eol=lf')
  assert.match(git(remote, 'show', 'main:.gitignore'), /^\.env\*$/m)
  assert.match(git(remote, 'ls-tree', '-r', 'main', 'bots/fern/blueprint/skills/water/'), /^100755/m)

  // Another computer.
  const other = makeStore('other')
  assert.equal((await other.connect(PRIVATE_URL, NONE)).headCommit, second.commit)
  assert.deepEqual(value(await other.read()), config())
  assert.deepEqual(value(await other.readAt(first.commit, NONE)).bots, [])
  await refuses(other.readAt('0'.repeat(40), NONE), 'not_found')
  await refuses(other.readAt('--help', NONE), 'not_found')

  await store.write(config('Hates rain.\n'))
  const third = await store.publish('Update', NONE)
  assert.equal((await other.pull(NONE)).headCommit, third.commit)
  assert.equal(value(await other.read()).bots[0]?.memory.index, 'Hates rain.\n')
  assert.equal(value(await other.readAt(second.commit, NONE)).bots[0]?.memory.index, 'Likes rain.\n')

  for (const { args } of pushes()) assert.ok(!args.some((arg) => /^(?:-f|--force.*|\+.*|--mirror|--all)$/.test(arg)))
  assert.ok(state.requests.every(({ cwd }) => cwd === null || cwd.startsWith(temp)))
})

test('reads the example private repository', async (t) => {
  const { store, temp, git, clone, commitFiles } = setup(t)
  const dir = clone(PRIVATE_URL, 'seed')
  cpSync(join(FIXTURES, 'private-repo'), dir, { recursive: true })
  const commit = commitFiles(dir, { 'README.md': 'Mine.\n' })
  assert.equal((await store.connect(PRIVATE_URL, NONE)).headCommit, commit)
  const read = value(await store.read())
  assert.deepEqual(read.bots.map(({ binding }) => binding.slug), ['fern', 'otto'])
  // A file Menagerie does not manage stays, and a removed bot goes.
  const { changedPaths } = await store.write({ ...read, bots: read.bots.slice(1) })
  assert.ok(changedPaths.includes('bots/fern/MEMORY.md') && !changedPaths.includes('README.md'))
  await store.publish('Remove Fern', NONE)
  git(dir, 'pull', '-q')
  assert.equal(existsSync(join(temp, 'seed', 'bots/fern')), false)
  assert.equal(existsSync(join(temp, 'seed', 'README.md')), true)
})

test('refuses a repository that holds something else', async (t) => {
  const { store, clone, commitFiles, temp } = setup(t)
  commitFiles(clone(PRIVATE_URL, 'seed'), { 'main.c': 'int main;\n' })
  await refuses(store.connect(PRIVATE_URL, NONE), 'invalid_config')
  assert.equal(await store.status(), null)
  assert.deepEqual(readdirSync(join(temp, 'managed')), [])
  await refuses(store.connect('file:///tmp/x', NONE), 'invalid_input')
  await refuses(store.connect(`https://user:${TOKEN}@git.example.com/x`, NONE), 'invalid_input')
})

test('never overwrites newer or diverged remote history', async (t) => {
  const { store, makeStore, git, clone, commitFiles, refs, state } = setup(t)
  await store.connect(PRIVATE_URL, NONE)
  await store.publish('Start', NONE)
  const other = makeStore('other')
  await other.connect(PRIVATE_URL, NONE)
  await other.write(config())
  await other.publish('Other computer', NONE)

  await store.write(config('Mine.\n'))
  let before = refs(PRIVATE_URL)
  await refuses(store.publish('Mine', NONE), 'plan_stale')
  assert.equal(refs(PRIVATE_URL), before)
  // Moving on works, and drops what was staged on the old version.
  assert.equal((await store.pull(NONE)).dirty, false)
  assert.deepEqual(value(await store.read()), config())

  // Someone else pushes between the fetch and the push.
  const seed = clone(PRIVATE_URL, 'seed')
  await store.write(config('Mine again.\n'))
  state.before = ({ args }) => {
    if (!args.includes('push')) return
    state.before = null
    commitFiles(seed, { 'bots/fern/MEMORY.md': 'Theirs.\n' })
    before = refs(PRIVATE_URL)
  }
  await refuses(store.publish('Race', NONE), 'conflict')
  assert.equal(refs(PRIVATE_URL), before)
  assert.equal((await store.status())?.ahead, 0)
  await store.pull(NONE)

  // Rewritten history.
  git(seed, 'commit', '-q', '--amend', '-m', 'rewritten')
  git(seed, 'push', '-q', '--force', 'origin', 'HEAD:main')
  before = refs(PRIVATE_URL)
  await store.write(config('Late.\n'))
  await refuses(store.pull(NONE), 'conflict')
  await refuses(store.publish('Late', NONE), 'conflict')
  assert.equal(refs(PRIVATE_URL), before)
})

test('refuses secrets in files before anything is stored', async (t) => {
  const { store, temp, state, refs } = setup(t)
  await store.connect(PRIVATE_URL, NONE)
  const { commit } = await store.publish('Start', NONE)
  const before = refs(PRIVATE_URL)
  const objects = snapshot(join(temp, 'managed/private/.git/objects'))
  await refuses(store.write(config(`Use ${TOKEN}\n`)), 'invalid_input', /bots\/fern\/MEMORY\.md:1/)
  const address = { kind: 'url' as const, name: 'plants', url: 'https://mcp.example.com/x8Kq2LmZ9vRt4WcY7bNh3JpD' }
  const bot = blueprint('fern')
  await refuses(
    store.write(config('ok', { ...bot, manifest: { ...bot.manifest, tools: [address] } })),
    'invalid_input'
  )
  assert.deepEqual(snapshot(join(temp, 'managed/private/.git/objects')), objects)
  await refuses(store.publish(`Add ${TOKEN}`, NONE), 'invalid_input')
  assert.equal(refs(PRIVATE_URL), before)
  assert.equal((await store.status())?.headCommit, commit)
  assert.ok(!JSON.stringify(state.requests).includes(TOKEN))
})

test('refuses a secret in any unpushed commit, even one removed again', async (t) => {
  const { store, git, refs, pushes } = setup(t)
  await store.connect(PRIVATE_URL, NONE)
  await store.publish('Start', NONE)
  const path = (await store.status())?.path ?? ''
  writeFileSync(join(path, 'notes.txt'), `key ${TOKEN}\n`)
  git(path, 'add', 'notes.txt')
  git(path, 'commit', '-q', '-m', 'oops')
  git(path, 'rm', '-q', 'notes.txt')
  git(path, 'commit', '-q', '-m', 'clean up')
  // Settings that would hide the change from the scanner.
  mkdirSync(join(path, '.git/info'), { recursive: true })
  writeFileSync(join(path, '.git/info/attributes'), '* -diff\n')
  assert.equal((await store.status())?.ahead, 2)

  const before = refs(PRIVATE_URL)
  const pushed = pushes().length
  await store.write(config())
  await refuses(store.publish('Save', NONE), 'invalid_input', /notes\.txt:1/)
  assert.equal(refs(PRIVATE_URL), before)
  assert.equal(pushes().length, pushed)
})

test('blocks the push when the list of changes is incomplete', async (t) => {
  const { store, runner, temp, state, pushes } = setup(t)
  await store.connect(PRIVATE_URL, NONE)
  for (const cut of [
    (text: string) => text.slice(0, -1),
    () => '',
    (text: string) => text.slice(0, text.indexOf('@@') + 20)
  ]) {
    const short = createConfigStore({
      managedReposDir: join(temp, 'managed'),
      clock: { now: () => 1 },
      isConfirmedPrivate: () => true,
      runner: {
        ...runner,
        exec: async (request, options) => {
          const result = await runner.exec(request, options)
          return request.args.includes('log') ? { ...result, stdout: Buffer.from(cut(result.stdout.toString())) } : result
        }
      }
    })
    await assert.rejects(short.publish('Start', NONE))
  }
  assert.equal(pushes().length, 0)
  assert.ok(state.requests.some(({ args }) => args.includes('log')))
})

test('pushes private files only to a repository known to be private', async (t) => {
  const { store, state, refs, pushes } = setup(t)
  const open = { exitCode: 0, stdout: '', stderr: '' }
  const offline = { exitCode: 128, stdout: '', stderr: 'fatal: Could not resolve host: git.example.com\n' }
  state.visibility = open
  await refuses(store.connect(PRIVATE_URL, NONE), 'repo_public')
  state.visibility = offline
  await refuses(store.connect(PRIVATE_URL, NONE), 'repo_visibility_unknown')

  state.visibility = PROMPT
  await store.connect(PRIVATE_URL, NONE)
  // The user's word never overrides a public or unknown answer.
  state.visibility = open
  await refuses(store.publish('Start', NONE), 'repo_public')
  state.visibility = offline
  await refuses(store.publish('Start', NONE), 'repo_visibility_unknown')
  state.visibility = PROMPT
  state.confirmed = false
  await refuses(store.publish('Start', NONE), 'repo_visibility_unknown', /confirm/)
  assert.equal(refs(PRIVATE_URL), '')
  assert.equal(pushes().length, 0)
  state.confirmed = true
  await store.publish('Start', NONE)
  assert.notEqual(refs(PRIVATE_URL), '')
})

test('refuses forbidden files and links found in the private repository', async (t) => {
  const { store, clone, commitFiles, commitLink } = setup(t)
  await store.connect(PRIVATE_URL, NONE)
  await store.publish('Start', NONE)
  await store.write(config())
  await store.publish('Save', NONE)
  const seed = clone(PRIVATE_URL, 'seed')
  commitFiles(seed, { 'bots/fern/.env': 'A=1\n' })
  commitLink(seed, 'bots/fern/memory/link.md', '/etc/passwd')
  await store.pull(NONE)
  const read = await store.read()
  assert.ok(!read.ok)
  assert.deepEqual(read.issues.map(({ path }) => path).sort(), ['bots/fern/.env', 'bots/fern/memory/link.md'])
  await refuses(store.write(config()), 'invalid_config')
})

// --- Workspace blueprints -----------------------------------------------------------------------

const FOLDER = '.menagerie/bots/otto'

function setupProject(t: TestContext) {
  const context = setup(t)
  const checkout = context.clone(PROJECT_URL, 'user-checkout')
  cpSync(join(FIXTURES, 'workspace-repo'), checkout, { recursive: true })
  const base = context.commitFiles(checkout, { 'README.md': 'Teapot\n', [`${FOLDER}/notes.txt`]: 'Not managed.\n' })
  const publication = (overrides: Partial<WorkspacePublication> = {}): WorkspacePublication => ({
    botSlug: 'otto',
    projectSlug: 'teapot',
    repoUrl: PROJECT_URL,
    path: FOLDER,
    baseRef: 'main',
    workspaceBaseRevision: base,
    branch: 'menagerie/otto-abc123',
    ...overrides
  })
  return { ...context, checkout, base, publication }
}

test('reads and publishes a blueprint without touching a dirty checkout', async (t) => {
  const { store, checkout, base, publication, git, bare, refs, state } = setupProject(t)
  // Staged, unstaged, untracked and stashed work, on another branch.
  git(checkout, 'switch', '-q', '-c', 'my-work')
  writeFileSync(join(checkout, 'README.md'), 'stashed\n')
  git(checkout, 'stash', '-q')
  writeFileSync(join(checkout, 'staged.txt'), 'staged\n')
  git(checkout, 'add', 'staged.txt')
  writeFileSync(join(checkout, FOLDER, 'SOUL.md'), 'UNFINISHED\n')
  writeFileSync(join(checkout, FOLDER, 'MEMORY.md'), 'private\n')
  const before = snapshot(checkout)

  const read = await store.readWorkspaceBlueprint({ repoUrl: PROJECT_URL, baseRef: null, path: FOLDER }, NONE)
  assert.deepEqual([read.baseRef, read.workspaceBaseRevision], ['main', base])
  assert.equal(value(read.blueprint).soul, 'Reviews changes to the fictional teapot.\n')

  const main = refs(PROJECT_URL)
  const bot = blueprint('otto')
  const result = await store.publishWorkspaceBlueprint(publication(), bot, NONE)
  assert.deepEqual(result, { branch: 'menagerie/otto-abc123', commit: result.commit, prUrl: null })
  assert.equal(refs(PROJECT_URL), `${main}\nrefs/heads/menagerie/otto-abc123 ${result.commit}`)
  assert.deepEqual(snapshot(checkout), before)

  const remote = bare(PROJECT_URL)
  assert.equal(git(remote, 'rev-parse', `${result.commit}^`), base)
  const changed = git(remote, '-c', 'core.quotePath=false', 'diff', '--name-status', base, result.commit).split('\n')
  assert.deepEqual(changed.map((line) => line.replace('\t', ' ')), [
    `M ${FOLDER}/SOUL.md`,
    `M ${FOLDER}/bot.json`,
    `D ${FOLDER}/skills/review/SKILL.md`,
    `A ${FOLDER}/skills/water/SKILL.md`,
    `A ${FOLDER}/skills/water/pump.bin`,
    `A ${FOLDER}/skills/water/run ☾.sh`,
    'A .menagerie/menagerie.json'
  ])
  const again = await store.readWorkspaceBlueprint(
    { repoUrl: PROJECT_URL, baseRef: result.branch, path: FOLDER },
    NONE
  )
  assert.deepEqual(value(again.blueprint), bot)
  assert.ok(!state.requests.some(({ command }) => command === 'gh'))
})

test('reports a missing branch, a missing blueprint and an invalid one', async (t) => {
  const { store, checkout, commitFiles } = setupProject(t)
  const read = (path: string, baseRef: string | null = null) =>
    store.readWorkspaceBlueprint({ repoUrl: PROJECT_URL, baseRef, path }, NONE)
  await refuses(read(FOLDER, 'nope'), 'not_found')
  await refuses(read('../otto'), 'invalid_input')
  assert.equal((await read('.menagerie/bots/fern')).blueprint, null)

  commitFiles(checkout, { [`${FOLDER}/skills/x/memory/a.md`]: 'x', [`${FOLDER}/MEMORY.md`]: 'x' })
  const { blueprint: found, workspaceBaseRevision } = await read(FOLDER)
  assert.ok(found && !found.ok)
  assert.equal(found.issues.filter(({ message }) => /memory is private/.test(message)).length, 2)
  // Publishing on top would keep those files, so it is refused too.
  await refuses(
    store.publishWorkspaceBlueprint(
      {
        botSlug: 'otto', projectSlug: 'teapot', repoUrl: PROJECT_URL, path: FOLDER, baseRef: 'main',
        workspaceBaseRevision, branch: 'menagerie/otto-abc123'
      },
      blueprint('otto'),
      NONE
    ),
    'invalid_config',
    /memory is private/
  )
})

test('refuses a blueprint folder that is a link', async (t) => {
  const { store, checkout, commitLink, publication, git } = setupProject(t)
  git(checkout, 'mv', '.menagerie', 'real')
  const base = commitLink(checkout, '.menagerie', 'real')
  const read = await store.readWorkspaceBlueprint({ repoUrl: PROJECT_URL, baseRef: null, path: FOLDER }, NONE)
  assert.equal(read.blueprint?.ok, false)
  await refuses(
    store.publishWorkspaceBlueprint(publication({ workspaceBaseRevision: base }), blueprint('otto'), NONE),
    'invalid_config',
    /link/
  )
})

test('refuses a moved base and a branch that already exists', async (t) => {
  const { store, checkout, commitFiles, publication, git, refs, pushes } = setupProject(t)
  git(checkout, 'push', '-q', 'origin', 'HEAD:refs/heads/menagerie/otto-taken1')
  let before = refs(PROJECT_URL)
  const publish = (overrides: Partial<WorkspacePublication> = {}) =>
    store.publishWorkspaceBlueprint(publication(overrides), blueprint('otto'), NONE)
  await refuses(publish({ branch: 'menagerie/otto-taken1' }), 'conflict')
  await refuses(publish({ branch: 'main' }), 'invalid_input')
  await refuses(publish({ baseRef: 'gone' }), 'plan_stale')
  commitFiles(checkout, { 'README.md': 'Moved\n' })
  before = refs(PROJECT_URL)
  await refuses(publish(), 'plan_stale')
  assert.equal(refs(PROJECT_URL), before)
  assert.equal(pushes().length, 0)
})

test('refuses memory and secrets in a blueprint', async (t) => {
  const { store, publication, refs, pushes, state } = setupProject(t)
  const before = refs(PROJECT_URL)
  const publish = (path: string, content = 'x') =>
    store.publishWorkspaceBlueprint(
      publication(),
      blueprint('otto', { skills: [{ path, encoding: 'utf8', content, executable: false }] }),
      NONE
    )
  for (const path of ['MEMORY.md', 'memory/a.md', 'skills/MEMORY.md', 'skills/x/memory/a.md', 'skills/x/Memory.md.bak']) {
    await refuses(publish(path), 'invalid_input')
  }
  await refuses(publish('skills/x/.env'), 'invalid_input')
  await refuses(publish('skills/x/SKILL.md', `one\n${TOKEN}\n`), 'invalid_input', /SKILL\.md:2/)
  await refuses(store.publishWorkspaceBlueprint(publication(), blueprint('fern'), NONE), 'invalid_input')
  assert.equal(refs(PROJECT_URL), before)
  assert.equal(pushes().length, 0)
  assert.ok(!JSON.stringify(state.requests).includes(TOKEN))
})

test('opens a pull request on GitHub, and keeps the pushed branch when that fails', async (t) => {
  const { store, publication, state } = setupProject(t)
  const url = 'https://github.com/acme/teapot/pull/7'
  const publish = (id: string) =>
    store.publishWorkspaceBlueprint(
      publication({ repoUrl: GITHUB_URL, branch: `menagerie/otto-${id}` }),
      blueprint('otto'),
      NONE
    )
  state.gh = { exitCode: 0, stdout: `${url}\n`, stderr: '' }
  assert.equal((await publish('aaaaaa')).prUrl, url)
  const { args = [] } = state.requests.find(({ command }) => command === 'gh') ?? {}
  assert.deepEqual(args.slice(0, 8), [
    'pr', 'create', '--repo', 'acme/teapot', '--head', 'menagerie/otto-aaaaaa', '--base', 'main'
  ])
  state.gh = { exitCode: 1, stdout: '', stderr: `bad ${TOKEN}` }
  assert.equal((await publish('bbbbbb')).prUrl, null)
  state.gh = { exitCode: 0, stdout: 'https://evil.example.com/pull/7', stderr: '' }
  assert.equal((await publish('cccccc')).prUrl, null)
})

test('makes a broken managed clone again', async (t) => {
  const { store, temp } = setupProject(t)
  const read = () => store.readWorkspaceBlueprint({ repoUrl: PROJECT_URL, baseRef: null, path: FOLDER }, NONE)
  await read()
  const [name = ''] = readdirSync(join(temp, 'managed'))
  writeFileSync(join(temp, 'managed', name, 'config'), 'broken [')
  assert.ok((await read()).blueprint?.ok)
})

test('cancelling stops before anything is pushed', async (t) => {
  const { store, publication, state, refs } = setupProject(t)
  const before = refs(PROJECT_URL)
  const controller = new AbortController()
  state.before = ({ args }) => {
    if (args.includes('push')) controller.abort()
  }
  const options = { signal: controller.signal, onSpawn: null }
  await refuses(store.publishWorkspaceBlueprint(publication(), blueprint('otto'), options), 'cancelled')
  assert.equal(refs(PROJECT_URL), before)
})

// --- Projects -----------------------------------------------------------------------------------

test('clones a project only into a folder that does not exist', async (t) => {
  const { runner, temp, checkout } = setupProject(t)
  const destination = join(temp, 'projects/games/teapot')
  await cloneProject(runner, { repoUrl: PROJECT_URL, destination }, NONE)
  assert.equal(readFileSync(join(destination, 'README.md'), 'utf8'), 'Teapot\n')
  assert.deepEqual(await inspectCheckout(runner, destination, NONE), {
    kind: 'checkout', originUrl: PROJECT_URL, dirty: false
  })
  const before = snapshot(checkout)
  await refuses(cloneProject(runner, { repoUrl: PROJECT_URL, destination: checkout }, NONE), 'conflict')
  assert.deepEqual(snapshot(checkout), before)

  const missing = { repoUrl: 'https://git.example.com/acme/none.git', destination: join(temp, 'projects/none') }
  await refuses(cloneProject(runner, missing, NONE), 'git_failed')
  await refuses(cloneProject(runner, { ...missing, repoUrl: 'ext::sh -c id' }, NONE), 'invalid_input')
  await refuses(cloneProject(runner, { ...missing, destination: 'relative' }, NONE), 'invalid_input')
  assert.deepEqual(readdirSync(join(temp, 'projects')), ['games'])
})

test('looks at an existing folder without changing it', async (t) => {
  const { runner, temp, checkout, git } = setupProject(t)
  const inspect = (path: string) => inspectCheckout(runner, path, NONE)
  assert.deepEqual(await inspect(join(temp, 'nothing')), { kind: 'absent' })
  // Inside a checkout, but not one itself.
  assert.deepEqual(await inspect(join(checkout, '.menagerie')), { kind: 'not-a-checkout' })
  git(checkout, 'remote', 'set-url', 'origin', `https://user:${TOKEN}@git.example.com/acme/teapot.git`)
  writeFileSync(join(checkout, 'README.md'), 'changed\n')
  const marker = join(temp, 'monitor-ran')
  const hook = join(temp, 'monitor.sh')
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`)
  chmodSync(hook, 0o755)
  git(checkout, 'config', 'core.fsmonitor', hook)
  const before = snapshot(checkout)
  assert.deepEqual(await inspect(checkout), { kind: 'checkout', originUrl: PROJECT_URL, dirty: true })
  assert.deepEqual(snapshot(checkout), before)
  assert.equal(existsSync(marker), false)
  git(checkout, 'remote', 'remove', 'origin')
  assert.deepEqual(await inspect(checkout), { kind: 'checkout', originUrl: null, dirty: true })
})

test('fresh connection accepts committed empty and generated-only backups without pushing', async t => {
  const { store, git, clone, refs, pushes } = setup(t)
  const dir = clone(PRIVATE_URL, 'seed')
  git(dir, 'commit', '--allow-empty', '-m', 'Empty')
  git(dir, 'push', 'origin', 'HEAD:main')
  const empty = refs(PRIVATE_URL)
  await store.connect(PRIVATE_URL, NONE)
  assert.equal(refs(PRIVATE_URL), empty)
  const config = value(await store.read())
  await store.write(config)
  await store.publish('Initialize', NONE)
  git(dir, 'pull', '-q')
  git(dir, 'rm', 'menagerie.json')
  git(dir, 'commit', '-m', 'Delete index')
  git(dir, 'push', 'origin', 'HEAD:main')
  const deleted = refs(PRIVATE_URL)
  await store.connect(PRIVATE_URL, NONE)
  assert.equal(refs(PRIVATE_URL), deleted)
  assert.equal(pushes().length, 1)
  assert.deepEqual(await store.write(config), { changedPaths: ['menagerie.json'] })
})

test('missing or bad backup indexes cannot overwrite partial data or custom support files', async t => {
  const { store, clone, commitFiles, git, pushes } = setup(t)
  const dir = clone(PRIVATE_URL, 'seed')
  for (const path of ['.gitignore', 'bots/fern/MEMORY.md', 'menagerie.json', '.menagerie/menagerie.json']) {
    commitFiles(dir, { [path]: 'unrecognized' })
    await refuses(store.connect(PRIVATE_URL, NONE), 'invalid_config')
    git(dir, 'rm', path)
  }
  assert.equal(pushes().length, 0)
})

test('project publication refuses conflicting indexes and private backup roots', async t => {
  const { store, checkout, commitFiles, publication, git, pushes, commitLink } = setupProject(t)
  const reject = async (workspaceBaseRevision: string, blockRead = true) => {
    const read = store.readWorkspaceBlueprint({ repoUrl: PROJECT_URL, baseRef: null, path: FOLDER, readOnly: true }, NONE)
    if (blockRead) await refuses(read, 'invalid_config')
    else assert.equal(value((await read).blueprint).soul, 'Reviews changes to the fictional teapot.\n')
    await refuses(store.readWorkspaceBlueprint({ repoUrl: PROJECT_URL, baseRef: null, path: FOLDER }, NONE), 'invalid_config')
    await refuses(store.publishWorkspaceBlueprint(publication({ workspaceBaseRevision }), blueprint('otto'), NONE), 'invalid_config')
  }
  for (const path of ['menagerie.json', 'bots/otto/binding.json', 'bots/otto/MEMORY.md', 'bots/otto/blueprint/bot.json',
    '.menagerie/Menagerie.json', '.menagerie/menagerie.json', '.menagerie/menagerie.json/x']) {
    await reject(commitFiles(checkout, { [path]: '{"schemaVersion":1,"kind":"menagerie"}' }))
    git(checkout, 'rm', path)
  }
  for (const invalid of ['{', '{"kind":"menagerie-project","schemaVersion":2}',
    '{"kind":"menagerie-project","schemaVersion":1,"bots":[]}']) {
    await reject(commitFiles(checkout, { '.menagerie/menagerie.json': invalid }))
  }
  git(checkout, 'rm', '.menagerie/menagerie.json')
  await reject(commitFiles(checkout, { 'bots/otto/memory/notes.md': 'private' }), false)
  git(checkout, 'rm', 'bots/otto/memory/notes.md')
  await reject(commitLink(checkout, 'bots/discord/memory/store.ts', '../other'))
  git(checkout, 'rm', 'bots/discord/memory/store.ts')
  await reject(commitLink(checkout, '.menagerie/menagerie.json', '../other'))
  assert.equal(pushes().length, 0)
})

test('indexed backups retain customized Git files through refresh, reconnect and save', async t => {
  const { store, git, clone, commitFiles, bare } = setup(t)
  await store.connect(PRIVATE_URL, NONE)
  await store.write(config())
  await store.publish('First save', NONE)
  const dir = clone(PRIVATE_URL, 'custom')
  const edited = commitFiles(dir, { '.gitignore': 'local.tmp\n', '.gitattributes': '*.md text eol=lf\n' })
  await store.pull(NONE)
  assert.deepEqual(value(await store.readAt(edited, NONE)), config())
  await store.connect(PRIVATE_URL, NONE)
  assert.deepEqual(value(await store.read()), config())
  assert.deepEqual((await store.write(config('Changed\n'))).changedPaths, ['bots/fern/MEMORY.md'])
  await store.publish('Next save', NONE)
  assert.equal(git(bare(PRIVATE_URL), 'diff', '--name-only', edited, 'main'), 'bots/fern/MEMORY.md')
  git(dir, 'pull', '-q')
  git(dir, 'rm', '-r', 'bots', 'projects', 'menagerie.json')
  commitFiles(dir, {})
  await refuses(store.connect(PRIVATE_URL, NONE), 'invalid_config')
})

for (const path of ['.menagerie/menagerie.json', 'bots/discord/memory/store.ts']) {
  test('project sharing preserves ' + path, async t => {
    const { store, git, checkout, commitFiles, bare, publication } = setupProject(t)
    const marker = path.startsWith('.')
    const base = commitFiles(checkout, { [path]: marker
      ? '{\r\n "kind": "menagerie-project", "schemaVersion": 1\r\n}\r\n' : 'export const store = {}\n' })
    const snapshot = await store.readWorkspaceBlueprint({ repoUrl: PROJECT_URL, baseRef: null, path: FOLDER }, NONE)
    assert.equal(snapshot.projectManifestMissing, !marker)
    const result = await store.publishWorkspaceBlueprint(publication({ workspaceBaseRevision: base }), blueprint('otto'), NONE)
    assert.equal(git(bare(PROJECT_URL), 'diff', '--name-only', base, result.commit, '--', path), '')
  })
}

test('index-only pull request describes the one file it adds', async t => {
  const { store, publication, state } = setupProject(t)
  const read = await store.readWorkspaceBlueprint({ repoUrl: GITHUB_URL, baseRef: null, path: FOLDER }, NONE)
  await store.publishWorkspaceBlueprint(publication({ repoUrl: GITHUB_URL }), value(read.blueprint), NONE)
  const { args = [] } = state.requests.find(({ command }) => command === 'gh') ?? {}
  assert.match(args[args.indexOf('--title') + 1], /project index/)
  assert.match(args[args.indexOf('--body') + 1], /only .menagerie\/menagerie.json.*unchanged/i)
})

test('a valid backup index never permits a Git support file link', async t => {
  const { store, clone, commitFiles, commitLink } = setup(t)
  const dir = clone(PRIVATE_URL, 'seed')
  commitFiles(dir, { 'menagerie.json': '{"schemaVersion":1,"kind":"menagerie"}' })
  await store.connect(PRIVATE_URL, NONE)
  commitLink(dir, '.gitignore', 'menagerie.json')
  await store.pull(NONE)
  assert.equal((await store.read()).ok, false)
  await refuses(store.write(config()), 'invalid_config')
  await refuses(store.connect(PRIVATE_URL, NONE), 'invalid_config')
})

for (const name of ['README.md', 'schema.sql', 'data.json']) {
  test('read-only project lookup ignores unrelated ' + name + ' without loading or publishing it', async t => {
    const { store, checkout, commitFiles, git, state, publication, pushes } = setupProject(t)
    const path = 'bots/discord/memory/' + name
    const base = commitFiles(checkout, { 'bots/discord/memory/store.ts': 'export const store = {}', [path]: 'unrelated' })
    const oid = git(checkout, 'rev-parse', 'HEAD:' + path)
    const source = { repoUrl: PROJECT_URL, baseRef: null, path: FOLDER }
    const snapshot = await store.readWorkspaceBlueprint({ ...source, readOnly: true }, NONE)
    assert.equal(value(snapshot.blueprint).soul, 'Reviews changes to the fictional teapot.\n')
    assert.ok(!JSON.stringify(snapshot).includes('unrelated'))
    assert.ok(!state.requests.some(req => req.args.includes('cat-file') && String(req.input).includes(oid)))
    await refuses(store.readWorkspaceBlueprint(source, NONE), 'invalid_config')
    await refuses(store.publishWorkspaceBlueprint(publication({ workspaceBaseRevision: base }), blueprint('otto'), NONE), 'invalid_config')
    assert.equal(pushes().length, 0)
  })
}
