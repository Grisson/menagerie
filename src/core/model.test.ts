import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import * as model from './model.ts'
import type {
  BotBlueprint,
  BotManifest,
  JobRecord,
  Plan,
  PortableFile,
  PrivateConfig,
  ValidationResult,
  WorkspacePublication
} from './model.ts'

const PRIVATE = 'private-repo'
const OTTO = 'workspace-repo/.menagerie/bots/otto'

function fixture(path: string): string {
  return readFileSync(new URL(`../../test/fixtures/${path}`, import.meta.url), 'utf8')
}

function value<T>(result: ValidationResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result))
  return result.value
}

function rejects(result: ValidationResult<unknown>, path: string, message = /./): void {
  assert.ok(!result.ok, `expected an issue at ${path}`)
  const issue = result.issues.find((entry) => entry.path === path)
  assert.ok(issue, `expected an issue at ${path}, got ${JSON.stringify(result.issues)}`)
  assert.match(issue.message, message)
}

function file(path: string, overrides: Partial<PortableFile> = {}): PortableFile {
  return { path, encoding: 'utf8', content: 'x\n', executable: false, ...overrides }
}

function blueprint(folder: string, skill: string): BotBlueprint {
  return {
    manifest: value(model.parseJsonText(fixture(`${folder}/bot.json`), model.parseBotManifest)),
    soul: fixture(`${folder}/SOUL.md`),
    skills: [file(skill, { content: fixture(`${folder}/${skill}`) })]
  }
}

function fern(): BotManifest {
  return blueprint(`${PRIVATE}/bots/fern/blueprint`, 'skills/watering/SKILL.md').manifest
}

function config(): PrivateConfig {
  const read = <T>(path: string, parse: (input: unknown) => ValidationResult<T>) =>
    value(model.parseJsonText(fixture(`${PRIVATE}/${path}`), parse))
  return {
    manifest: read('menagerie.json', model.parseManifest),
    projects: [
      read('projects/moon-garden.json', model.parseProject),
      read('projects/teapot.json', model.parseProject)
    ],
    bots: [
      {
        binding: read('bots/fern/binding.json', model.parseBinding),
        blueprint: blueprint(`${PRIVATE}/bots/fern/blueprint`, 'skills/watering/SKILL.md'),
        memory: {
          index: fixture(`${PRIVATE}/bots/fern/MEMORY.md`),
          files: [
            file('memory/cactus.md', { content: fixture(`${PRIVATE}/bots/fern/memory/cactus.md`) })
          ]
        }
      },
      {
        binding: read('bots/otto/binding.json', model.parseBinding),
        blueprint: null,
        memory: { index: null, files: [] }
      }
    ]
  }
}

function publication(): WorkspacePublication {
  return {
    botSlug: 'otto',
    projectSlug: 'teapot',
    repoUrl: 'https://git.example.com/acme/teapot.git',
    path: '.menagerie/bots/otto',
    baseRef: 'main',
    workspaceBaseRevision: 'c'.repeat(40),
    branch: model.publicationBranch('otto', 'a1b2c3')
  }
}

const DIGEST = `sha256:${'a'.repeat(64)}`

function runningJob(): JobRecord {
  return {
    schemaVersion: 1,
    id: 'job-1',
    kind: 'restore',
    status: 'running',
    workerInstanceId: 'worker-1',
    startedAt: 1000,
    heartbeatAt: 2000,
    finishedAt: null,
    childPid: 4321,
    progress: { completed: 1, total: null, message: 'Cloning Teapot' },
    error: null,
    planDigest: DIGEST,
    publications: [],
    outcome: null
  }
}

test('accepts the example private repository and workspace blueprint', () => {
  assert.deepEqual(value(model.parsePrivateConfig(config())), config())
  const otto = blueprint(OTTO, 'skills/review/SKILL.md')
  assert.deepEqual(value(model.parseBlueprint(otto)), otto)
})

test('fixture documents are already canonical', () => {
  for (const path of [
    `${PRIVATE}/menagerie.json`,
    `${PRIVATE}/projects/teapot.json`,
    `${PRIVATE}/projects/moon-garden.json`,
    `${PRIVATE}/bots/fern/binding.json`,
    `${PRIVATE}/bots/fern/blueprint/bot.json`,
    `${PRIVATE}/bots/otto/binding.json`,
    `${OTTO}/bot.json`
  ]) {
    assert.equal(model.canonicalJson(JSON.parse(fixture(path))), fixture(path), path)
  }
})

test('fixture locations match the repository layout', () => {
  const { repoPaths } = model
  for (const path of [
    repoPaths.manifest,
    repoPaths.project('teapot'),
    repoPaths.botBinding('fern'),
    `${repoPaths.privateBlueprint('fern')}/bot.json`,
    repoPaths.botMemoryIndex('fern'),
    `${repoPaths.botMemoryDir('fern')}/cactus.md`
  ]) {
    assert.ok(fixture(`${PRIVATE}/${path}`), path)
  }
  assert.ok(fixture(`workspace-repo/${repoPaths.workspaceBlueprint('otto')}/bot.json`))
})

test('canonical JSON does not depend on key order', () => {
  const expected = '{\n  "10": [],\n  "9": {},\n  "a": [\n    1,\n    {\n      "x": null,\n      "y": "é"\n    }\n  ],\n  "b": 0\n}\n'
  assert.equal(model.canonicalJson({ b: -0, a: [1, { y: 'é', x: null }], 9: {}, 10: [] }), expected)
  assert.equal(model.canonicalJson({ 10: [], 9: {}, a: [1, { x: null, y: 'é' }], b: 0 }), expected)
})

test('canonical JSON names the path of anything that is not strict JSON', () => {
  const loop: Record<string, unknown> = {}
  loop.self = loop
  for (const [input, message] of [
    [{ a: [{ b: undefined }] }, /^\$\.a\[0\]\.b: undefined/],
    [undefined, /^\$: undefined/],
    [[1, , 2], /^\$\[1\]: undefined/],
    [{ n: Number.NaN }, /^\$\.n: number/],
    [{ n: Number.POSITIVE_INFINITY }, /^\$\.n: number/],
    [{ n: 1n }, /^\$\.n: bigint/],
    [{ f: () => 1 }, /^\$\.f: function/],
    [{ d: new Date(0) }, /^\$\.d: not a plain object/],
    [new Map(), /^\$: not a plain object/],
    [loop, /^\$\.self: circular/]
  ] as [unknown, RegExp][]) {
    assert.throws(() => model.canonicalJson(input), { name: 'TypeError', message })
  }
  const shared = { ok: true }
  assert.doesNotThrow(() => model.canonicalJson([shared, shared]))
})

test('validated values survive a strict JSON round trip', () => {
  const settings = value(model.parseSettings({}))
  const request = value(model.parsePlanRequest({ kind: 'connect' }))
  for (const item of [config(), runningJob(), settings, request]) {
    assert.deepEqual(JSON.parse(model.canonicalJson(item)), item)
  }
  // Missing and undefined are both refused rather than passed on.
  const { model: _, ...withoutModel } = fern()
  rejects(model.parseBotManifest(withoutModel), '$.model', /required/)
  rejects(model.parseBotManifest({ ...fern(), model: undefined }), '$.model', /required/)
})

test('digests follow contents, not key order', async () => {
  assert.equal(
    await model.digestOf({}),
    // printf '{}\n' | sha256sum
    'sha256:ca3d163bab055381827226140568f3bef7eaac187cebd76878e0b63e9e442356'
  )
  const plan: Plan = {
    schemaVersion: 1,
    request: { kind: 'restore', projectSlugs: ['teapot'], botSlugs: [] },
    baseCommit: null,
    localDigest: DIGEST,
    workspacePublications: [publication()],
    actions: [],
    conflicts: [],
    warnings: []
  }
  const reordered = Object.fromEntries(Object.entries(plan).reverse()) as Plan
  assert.equal(await model.planDigest(plan), await model.planDigest(reordered))
  assert.notEqual(await model.planDigest(plan), await model.planDigest({ ...plan, warnings: ['x'] }))
  const moved = { ...publication(), workspaceBaseRevision: 'd'.repeat(40) }
  assert.notEqual(
    await model.planDigest(plan),
    await model.planDigest({ ...plan, workspacePublications: [moved] })
  )
})

test('rejects unknown fields, wrong versions and malformed JSON', () => {
  const manifest = config().manifest
  rejects(model.parseManifest({ ...manifest, extra: 1 }), '$.extra', /not a known field/)
  rejects(model.parseManifest(JSON.parse('{"__proto__": {"a": 1}}')), '$.__proto__')
  rejects(model.parseManifest({ ...manifest, schemaVersion: 2 }), '$.schemaVersion', /newer/)
  rejects(model.parseManifest({ ...manifest, schemaVersion: '1' }), '$.schemaVersion')
  for (const input of [null, [], 'text', 1]) rejects(model.parseManifest(input), '$')
  rejects(model.parseJsonText('{"a": <<<<<<< HEAD', model.parseManifest), '$', /not valid JSON/)
  assert.ok(model.parseJsonText(`\uFEFF${model.canonicalJson(manifest)}`, model.parseManifest).ok)
})

test('rejects unsafe slugs', () => {
  for (const slug of ['a', 'moon-garden', '2048', 'a'.repeat(64)]) {
    assert.ok(model.parseSlug(slug).ok, slug)
  }
  for (const slug of [
    '', '..', '../x', 'a/b', 'a\\b', 'A', '-a', 'a-', 'a--b', 'a.b', 'a b', 'é', 'a\n',
    'con', 'nul', 'com1', 'a'.repeat(65)
  ]) {
    rejects(model.parseSlug(slug), '$')
  }
})

test('rejects unsafe repository URLs', () => {
  for (const url of [
    'https://git.example.com/acme/teapot.git',
    'https://git.example.com:8443/acme/teapot',
    'ssh://git@git.example.com:2222/acme/teapot.git',
    'git@git.example.com:acme/teapot.git'
  ]) {
    assert.ok(model.parseRepoUrl(url).ok, url)
  }
  for (const url of [
    '',
    'http://git.example.com/acme/teapot.git',
    'https://user:hunter2@git.example.com/acme/teapot.git',
    'https://sometoken@git.example.com/acme/teapot.git',
    'https://git.example.com/acme/teapot.git?access_token=abc',
    'https://git.example.com/acme/../teapot.git',
    'https://git.example.com/',
    'ssh://git:hunter2@git.example.com/acme/teapot.git',
    'ssh://-oProxyCommand=x/acme',
    'git@git.example.com:-x/teapot',
    '--upload-pack=touch x',
    'ext::sh -c id',
    'file:///srv/teapot.git',
    '/srv/teapot.git',
    '../teapot.git',
    'https://git.example.com/acme/teapot.git\n'
  ]) {
    rejects(model.parseRepoUrl(url), '$')
  }
})

test('rejects paths that escape or do not work on every platform', () => {
  const project = config().projects[0]!
  for (const directory of [
    '', '/srv', '..', '../x', 'a/../b', './a', 'a//b', 'a/', 'C:/x', 'C:x', 'a\\b', '\\\\host\\x',
    'a:b', 'a*', 'a\0b', 'a\nb', 'a.', 'a ', 'aux', 'x/NUL.txt', '.git/hooks', 'x/.GIT', 'GIT~1',
    'cafe\u0301'
  ]) {
    rejects(model.parseProject({ ...project, directory }), '$.directory')
  }
  assert.ok(model.parseProject({ ...project, directory: '.config/caf\u00e9/x.y' }).ok)
})

test('rejects base refs Git would refuse or read as an option', () => {
  const project = config().projects[0]!
  for (const baseRef of ['main', 'origin/main', 'release/1.2', 'HEAD-start']) {
    assert.ok(model.parseProject({ ...project, baseRef }).ok, baseRef)
  }
  for (const baseRef of ['HEAD', '', '-x', 'a..b', 'a b', 'a~1', 'a:b', 'x.lock', 'a/', '@{-1}', 'a//b']) {
    rejects(model.parseProject({ ...project, baseRef }), '$.baseRef')
  }
})

test('blueprints cannot carry memory', () => {
  const otto = blueprint(OTTO, 'skills/review/SKILL.md')
  rejects(model.parseBlueprint({ ...otto, memory: { index: 'x', files: [] } }), '$.memory')
  for (const path of [
    'MEMORY.md',
    'memory/x.md',
    'skills/MEMORY.md',
    'skills/a/memory.md',
    'skills/review/memory/cactus.md',
    'skills/review/Memory/cactus.md',
    'skills/memory/SKILL.md',
    'skills/a/memory.md/x'
  ]) {
    rejects(model.parseBlueprint({ ...otto, skills: [file(path)] }), '$.skills[0].path')
  }
})

test('blueprints may mention memory in longer names', () => {
  const otto = blueprint(OTTO, 'skills/review/SKILL.md')
  const skills = [file('skills/memory-palace/SKILL.md'), file('skills/a/in-memory.md')]
  assert.ok(model.parseBlueprint({ ...otto, skills }).ok)
})

test('rejects a path that is both a file and a folder, in either order', () => {
  const otto = blueprint(OTTO, 'skills/review/SKILL.md')
  const skills = (...paths: string[]) =>
    model.parseBlueprint({ ...otto, skills: paths.map((path) => file(path)) })
  rejects(skills('skills/a', 'skills/A/x'), '$.skills[1].path', /also a file/)
  rejects(skills('skills/A/x', 'skills/a'), '$.skills[0].path', /also a file/)
  rejects(skills('skills/a/b/c/d', 'skills/A/B'), '$.skills[0].path', /also a file/)
  assert.ok(skills('skills/a/x', 'skills/a/y', 'skills/ab').ok)
  const files = [file('memory/a/x'), file('memory/A')]
  rejects(model.parseBotMemory({ index: null, files }), '$.files[0].path', /also a file/)
})

test('workspace publications are bound to a base revision and their own branch', () => {
  const valid = publication()
  assert.deepEqual(value(model.parseWorkspacePublication(valid)), valid)
  assert.deepEqual(JSON.parse(model.canonicalJson(valid)), valid)
  const invalid = (change: object, path: string) =>
    rejects(model.parseWorkspacePublication({ ...valid, ...change }), path)
  for (const workspaceBaseRevision of [null, 'main', 'abc1234']) {
    invalid({ workspaceBaseRevision }, '$.workspaceBaseRevision')
  }
  for (const baseRef of [null, 'HEAD']) invalid({ baseRef }, '$.baseRef')
  for (const branch of ['main', 'menagerie/otto', 'menagerie/fern-a1b2c3', 'menagerie/otto-A1B2C3']) {
    invalid({ branch }, '$.branch')
  }
  invalid({ path: '.menagerie/bots/fern' }, '$.path')
  invalid({ projectPath: '/home/demo/teapot' }, '$.projectPath')
})

test('job records keep published pull requests, with null for none', () => {
  const published = {
    botSlug: 'otto',
    branch: publication().branch,
    commit: 'c'.repeat(40),
    prUrl: 'https://git.example.com/acme/teapot/pull/7'
  }
  for (const prUrl of [published.prUrl, null]) {
    const job = { ...runningJob(), publications: [{ ...published, prUrl }] }
    assert.deepEqual(value(model.parseJob(job)), job)
    assert.deepEqual(JSON.parse(model.canonicalJson(job)), job)
  }
  const { prUrl: _, ...withoutUrl } = published
  const job = (entry: object) => model.parseJob({ ...runningJob(), publications: [entry] })
  rejects(job(withoutUrl), '$.publications[0].prUrl', /required/)
  rejects(job({ ...published, prUrl: 'javascript:alert(1)' }), '$.publications[0].prUrl')
})

test('rejects unsafe or clashing bot files', () => {
  const memory = (...files: unknown[]) => model.parseBotMemory({ index: null, files })
  rejects(memory(file('skills/x.md')), '$.files[0].path', /inside memory/)
  rejects(memory(file('memory/../../x')), '$.files[0].path')
  rejects(memory(file('memory/a.md'), file('memory/A.md')), '$.files[1]', /duplicates/)
  rejects(memory(file('memory/a', { encoding: 'base64', content: '?' })), '$.files[0].content')
  rejects(memory(file('memory/a', { content: '\ud800' })), '$.files[0].content')
  assert.ok(memory(file('memory/a', { encoding: 'base64', content: 'AAE=' })).ok)
})

test('rejects credentials in bot tools', () => {
  const withTool = (tool: unknown) => model.parseBotManifest({ ...fern(), tools: [tool] })
  const url = (target: string) => withTool({ kind: 'url', name: 'demo', url: target })
  const command = (target: string) => withTool({ kind: 'command', name: 'demo', command: target })
  assert.ok(url('https://mcp.example.com/mcp?project_ref=teapot').ok)
  assert.ok(command('npx -y @example/server --port 8080').ok)
  assert.ok(command('env DEMO_TOKEN=$DEMO_TOKEN demo-server').ok)
  assert.ok(command('demo --header "Authorization: Bearer $DEMO"').ok)
  for (const target of [
    'https://user:pass@mcp.example.com/',
    'https://user@mcp.example.com/',
    'https://mcp.example.com/?api_key=abc',
    'https://mcp.example.com/#token',
    'file:///etc/passwd'
  ]) {
    rejects(url(target), '$.tools[0].url')
  }
  for (const target of [
    'env DEMO_API_KEY=abc demo-server',
    'demo --token abc',
    'demo --api-key=abc',
    'demo --header "Authorization: Bearer abcdefgh1234"',
    `demo ghp_${'a'.repeat(36)}`,
    '--flag-first',
    'demo\nrm x'
  ]) {
    rejects(command(target), '$.tools[0].command')
  }
  rejects(withTool({ kind: 'url', name: 'x', url: 'https://a.example', token: 'x' }), '$.tools[0].token')
  rejects(withTool({ kind: 'constructor' }), '$.tools[0].kind')
  const twice = { kind: 'url', name: 'x', url: 'https://a.example' }
  rejects(model.parseBotManifest({ ...fern(), tools: [twice, twice] }), '$.tools[1]')
})

test('rejects bot choices the Orca CLI does not offer', () => {
  rejects(model.parseBotManifest({ ...fern(), codeWork: 'default' }), '$.codeWork')
  rejects(model.parseBotManifest({ ...fern(), questions: 'email' }), '$.questions')
  rejects(model.parseBotManifest({ ...fern(), agent: '--all-bots' }), '$.agent')
  rejects(model.parseBotManifest({ ...fern(), purpose: 'two\nlines' }), '$.purpose')
})

test('each bot has exactly one blueprint owner', () => {
  const base = config()
  const [fernBot, ottoBot] = base.bots as [(typeof base.bots)[0], (typeof base.bots)[0]]
  const bots = (...list: unknown[]) => model.parsePrivateConfig({ ...base, bots: list })
  rejects(bots({ ...fernBot, blueprint: null }), '$.bots[0].blueprint')
  rejects(bots({ ...ottoBot, blueprint: fernBot.blueprint }), '$.bots[0].blueprint')
  rejects(bots(fernBot, fernBot), '$.bots[1]', /duplicates/)
  const manifest = { ...fern(), slug: 'other' }
  rejects(
    bots({ ...fernBot, blueprint: { ...fernBot.blueprint, manifest } }),
    '$.bots[0].blueprint.manifest.slug'
  )
  rejects(
    model.parsePrivateConfig({ ...base, projects: [] }),
    '$.bots[1].binding.source.projectSlug',
    /unknown project/
  )
  const source = { ...ottoBot.binding.source, path: '.menagerie/bots/fern' }
  rejects(model.parseBinding({ ...ottoBot.binding, source }), '$.source.path')
})

test('rejects projects that would share a folder', () => {
  const base = config()
  for (const directory of ['Teapot', 'teapot/inner']) {
    const projects = [{ ...base.projects[0], directory }, base.projects[1]]
    const result = model.parsePrivateConfig({ ...base, projects })
    assert.ok(!result.ok && /overlaps/.test(result.issues[0]!.message), directory)
  }
})

test('job records keep their status and fields consistent', () => {
  const job = runningJob()
  const error = { code: 'interrupted', message: 'The worker stopped.', retryable: true }
  const done = { ...job, status: 'succeeded', finishedAt: 3000, childPid: null }
  const interrupted = { ...done, status: 'interrupted', error }
  for (const valid of [job, done, interrupted, { ...done, status: 'cancelled' }]) {
    assert.deepEqual(value(model.parseJob(valid)), valid)
  }
  const withOutcome = {
    ...done,
    outcome: {
      subject: 'Fern',
      problems: [],
      warnings: ['Backup folder left alone.'],
      steps: [{ botSlug: 'fern', summary: 'Create Fern in Orca.' }],
      changes: ['Update Fern']
    }
  }
  assert.deepEqual(value(model.parseJob(withOutcome)), withOutcome)
  // v0.3.0 persisted job records lack `outcome`; parseJob defaults it to null for recovery.
  const { outcome: _omitted, ...legacyV030 } = done
  assert.deepEqual(value(model.parseJob(legacyV030)), { ...legacyV030, outcome: null })
  rejects(model.parseJob({ ...done, outcome: 'invalid' }), '$.outcome')
  rejects(model.parseJob({ ...done, outcome: { ...withOutcome.outcome, steps: [{ botSlug: '../bad', summary: 'x' }] } }), '$.outcome.steps[0].botSlug')
  rejects(model.parseJob({ ...done, outcome: { ...withOutcome.outcome, warnings: ['a'.repeat(501)] } }), '$.outcome.warnings[0]')
  rejects(model.parseJob({ ...job, finishedAt: 3000 }), '$.finishedAt')
  rejects(model.parseJob({ ...done, finishedAt: null }), '$.finishedAt')
  rejects(model.parseJob({ ...done, childPid: 4321 }), '$.childPid')
  rejects(model.parseJob({ ...interrupted, error: null }), '$.error')
  rejects(model.parseJob({ ...done, error }), '$.error')
  rejects(model.parseJob({ ...job, heartbeatAt: 1.5 }), '$.heartbeatAt')
  rejects(model.parseJob({ ...job, planDigest: 'abc' }), '$.planDigest')
  for (const childPid of [-1, 0, 1]) rejects(model.parseJob({ ...job, childPid }), '$.childPid')
})

test('validates plan requests from the panel', () => {
  const save = {
    kind: 'save',
    projects: [{ orcaRepoId: 'repo-1', slug: 'teapot' }],
    bots: [{ orcaBotId: 'bot-1', slug: 'fern', source: { kind: 'private' }, manifest: fern() }]
  }
  assert.deepEqual(value(model.parsePlanRequest(save)), save)
  const renamed = { ...save, bots: [{ ...save.bots[0], slug: 'other' }] }
  rejects(model.parsePlanRequest(renamed), '$.bots[0].manifest.slug')
  const restore = { kind: 'restore', projectSlugs: ['../x'], botSlugs: [] }
  rejects(model.parsePlanRequest(restore), '$.projectSlugs[0]')
  rejects(model.parsePlanRequest({ kind: 'delete' }), '$.kind')
})

test('accepts optional draft purposes while keeping version 1 bot files strict', () => {
  const manifest = fern()
  for (const purpose of [null, '', '  ', 'Care for plants']) {
    const draft = { ...manifest, purpose }
    const expected = { ...manifest, purpose: purpose?.trim() || null }
    assert.deepEqual(value(model.parseBotManifestDraft(draft)), expected)
    const bot = { orcaBotId: 'bot-1', slug: 'fern', source: { kind: 'private' }, manifest: draft }
    const save = { kind: 'save', projects: [], bots: [bot] }
    assert.deepEqual(value(model.parsePlanRequest(save)), {
      ...save, bots: [{ ...bot, manifest: expected }]
    })
    if (!expected.purpose) rejects(model.parseBotManifest(draft), '$.purpose')
  }
  assert.equal(model.SCHEMA_VERSION, 1)
  assert.ok(model.parseBotManifest({ ...manifest, purpose: '-legacy' }).ok)
})

test('rejects unsafe draft purposes in save requests', () => {
  for (const purpose of ['-x', ' --offer', 'two\nlines', 'x'.repeat(2001), 1, undefined]) {
    const manifest = { ...fern(), purpose }
    const bot = { orcaBotId: 'bot-1', slug: 'fern', source: { kind: 'private' }, manifest }
    rejects(model.parsePlanRequest({ kind: 'save', projects: [], bots: [bot] }), '$.bots[0].manifest.purpose')
  }
})

test('validates project blueprint imports without private repository settings', () => {
  const request = {
    kind: 'import-blueprint', repoUrl: 'https://example.com/team/project.git',
    baseRef: 'release/v2', botSlug: 'fern'
  }
  assert.deepEqual(value(model.parsePlanRequest(request)), request)
  const job = { ...runningJob(), kind: request.kind }
  assert.deepEqual(value(model.parseJob(job)), job)
  for (const [key, invalid] of Object.entries({
    repoUrl: ['https://token@example.com/repo', '/tmp/project', 'ext::cmd'],
    baseRef: ['HEAD', '-main', '../main'],
    botSlug: ['../fern', 'CON', '']
  })) {
    for (const input of [...invalid, null, undefined]) {
      rejects(model.parsePlanRequest({ ...request, [key]: input }), '$.' + key)
    }
  }
  rejects(model.parsePlanRequest({ ...request, path: '/tmp' }), '$.path')
})

test('validates standalone publish-blueprint requests and jobs with optional purpose', () => {
  const draft = { ...fern(), purpose: null }
  const request = {
    kind: 'publish-blueprint',
    projectRepoUrl: 'https://example.com/team/project.git',
    baseRef: 'main',
    botSlug: 'fern',
    bot: { orcaBotId: 'bot-1', manifest: draft, replaceSettings: false }
  }
  assert.deepEqual(value(model.parsePlanRequest(request)), request)
  assert.deepEqual(
    value(model.parsePlanRequest({ ...request, bot: { orcaBotId: 'bot-1', manifest: null, replaceSettings: false } })),
    { ...request, bot: { orcaBotId: 'bot-1', manifest: null, replaceSettings: false } }
  )
  const job = { ...runningJob(), kind: 'publish-blueprint' as const }
  assert.deepEqual(value(model.parseJob(job)), job)

  rejects(
    model.parsePlanRequest({
      ...request,
      bot: { orcaBotId: 'bot-1', manifest: { ...draft, slug: 'other' }, replaceSettings: false }
    }),
    '$.bot.manifest.slug'
  )
  for (const [key, invalid] of Object.entries({
    projectRepoUrl: ['https://token@example.com/repo', '/tmp/project', 'ext::cmd'],
    baseRef: ['HEAD', '-main', '../main'],
    botSlug: ['../fern', 'CON', '']
  })) {
    for (const input of [...invalid, null, undefined]) {
      rejects(model.parsePlanRequest({ ...request, [key]: input }), '$.' + key)
    }
  }
  for (const replaceSettings of [undefined, null, 'true']) {
    rejects(model.parsePlanRequest({ ...request, bot: { ...request.bot, replaceSettings } }), '$.bot.replaceSettings')
  }
  rejects(model.parsePlanRequest({ ...request, bot: { orcaBotId: '-bad', manifest: null, replaceSettings: false } }), '$.bot.orcaBotId')
})

test('backup folder updates are included in plan approval', async () => {
  const plan: Plan = {
    schemaVersion: 1, request: { kind: 'connect' }, baseCommit: null, localDigest: DIGEST,
    workspacePublications: [], conflicts: [], warnings: [],
    actions: [{
      id: 'backup', kind: 'update-backup-folder', projectSlug: null, botSlug: null,
      paths: ['/home/me/backup'], summary: 'Update backup folder', needsUser: false
    }]
  }
  assert.notEqual(await model.planDigest(plan), await model.planDigest({ ...plan, actions: [] }))
})

test('validates and trims the optional backup parent folder', () => {
  for (const backupParentDir of [null, '', '   ']) {
    assert.equal(value(model.parseSettings({ backupParentDir })).backupParentDir, null)
  }
  for (const path of ['/home/me', '~/Backups', 'C:\\Backups']) {
    assert.equal(value(model.parseSettings({ backupParentDir: ' ' + path + ' ' })).backupParentDir, path)
  }
  for (const backupParentDir of ['relative', '/two\nlines', 5]) {
    rejects(model.parseSettings({ backupParentDir }), '$.backupParentDir')
  }
})

test('reads settings, treating blanks as unset', () => {
  assert.deepEqual(value(model.parseSettings({ privateRepoUrl: ' ', projectsRoot: '~/src' })), {
    privateRepoUrl: null,
    backupParentDir: null,
    orcaCliPath: null
  })
  assert.ok(model.parseSettings({ projectsRoot: 'C:\\src', orcaCliPath: '/opt/orca' }).ok)
  rejects(model.parseMenagerieSettings({ projectsRoot: 'src' }), '$.projectsRoot')
  const restore = { kind: 'restore', botSlugs: [], projectSlugs: ['teapot'] }
  for (const input of [restore, { ...restore, cloneRoot: ' ' }]) {
    assert.deepEqual(value(model.parsePlanRequest(input)), { ...restore, cloneRoot: null })
  }
  rejects(model.parsePlanRequest({ ...restore, cloneRoot: 'relative' }), '$.cloneRoot')
  rejects(model.parseSettings({ orcaCliPath: 7 }), '$.orcaCliPath')
  const url = 'https://user:hunter2@git.example.com/x'
  const result = model.parseSettings({ privateRepoUrl: url })
  rejects(result, '$.privateRepoUrl')
  assert.ok(!JSON.stringify(result).includes('hunter2'))
})

test('validates per-computer state', () => {
  const state = {
    schemaVersion: 1,
    lastSyncedCommit: 'b'.repeat(40),
    lastSyncedAt: 1000,
    projects: [{ slug: 'teapot', orcaRepoId: 'repo-1', path: 'C:\\src\\teapot' }],
    bots: [{ slug: 'fern', orcaBotId: 'bot-1', syncedDigest: DIGEST }]
  }
  assert.deepEqual(value(model.parseLocalState(state)), state)
  rejects(model.parseLocalState({ ...state, lastSyncedCommit: 'HEAD' }), '$.lastSyncedCommit')
})

test('overwrite is an optional boolean for private bot saves only', () => {
  const bot = { orcaBotId: 'bot-1', slug: 'fern', source: { kind: 'private' }, manifest: null }
  const save = (overwrite: unknown, source = bot.source) => ({
    kind: 'save', projects: [], bots: [{ ...bot, source, overwrite }]
  })
  const workspace = { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/fern' }
  for (const request of [save(true), save(false), save(false, workspace)]) {
    assert.deepEqual(value(model.parsePlanRequest(request)), request)
  }
  for (const request of [save(true, workspace), save('true'), save(null), save(1)]) {
    rejects(model.parsePlanRequest(request), '$.bots[0].overwrite')
  }
})

test('v0.6.0: overwrite is an optional boolean for restoring one bot on its own', () => {
  const restore = { kind: 'restore', projectSlugs: [] as string[], botSlugs: ['fern'] }
  for (const overwrite of [true, false]) {
    for (const input of [{ ...restore, overwrite }, { ...restore, overwrite, cloneRoot: null }]) {
      assert.deepEqual(value(model.parsePlanRequest(input)), { ...restore, overwrite, cloneRoot: null })
    }
  }
  const bulk = { ...restore, botSlugs: ['fern', 'otto'], projectSlugs: ['teapot'], cloneRoot: '~/Code' }
  assert.deepEqual(value(model.parsePlanRequest(bulk)), bulk)
  assert.deepEqual(value(model.parsePlanRequest({ ...bulk, overwrite: false })), { ...bulk, overwrite: false })
  for (const input of [
    { botSlugs: [] }, { botSlugs: ['fern', 'otto'] }, { projectSlugs: ['teapot'] }, { cloneRoot: '~/Code' }
  ]) {
    rejects(model.parsePlanRequest({ ...restore, overwrite: true, ...input }), '$.overwrite')
  }
  for (const overwrite of ['true', null, 1]) {
    rejects(model.parsePlanRequest({ ...restore, overwrite }), '$.overwrite')
  }
})
