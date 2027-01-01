import { listProjectBlueprints, readProjectBlueprint } from './project-blueprints.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { createGitRunner, createProcessRunner } from './runner.ts'

const repoUrl = 'https://git.example.com/team/test.git'

function setup(t: TestContext) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'menagerie-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = join(root, 'gitconfig')
  const bare = join(root, 'test.git')
  writeFileSync(config, [
    '[user]', 'name = Test', 'email = test@example.com', '[core]', 'autocrlf = false',
    '[url "' + bare.replaceAll('\\', '/') + '"]', 'insteadOf = ' + repoUrl
  ].join('\n'))
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'
  }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const real = createProcessRunner()
  const runner = createGitRunner({
    clock: { now: Date.now },
    runner: { run: (request, options) => real.run({ ...request, env: {
      ...request.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1'
    } }, options) }
  })
  const projectPath = join(root, 'project')
  git(root, 'init', '--bare', '-b', 'main', bare)
  git(root, 'clone', repoUrl, projectPath)
  const run = (...args: string[]) => git(projectPath, ...args)
  const add = (slug: string) => {
    const folder = join(projectPath, '.menagerie', 'bots', slug)
    mkdirSync(join(folder, 'skills', 'review'), { recursive: true })
    writeFileSync(join(folder, 'bot.json'), JSON.stringify({
      schemaVersion: 1, slug, name: 'Reviewer', agent: 'codex', purpose: 'Review code.',
      codeWork: null, effort: null, questions: null, model: null,
      tools: [{ kind: 'command', name: 'review', command: 'review' }]
    }))
    writeFileSync(join(folder, 'SOUL.md'), 'Original\n')
    writeFileSync(join(folder, 'skills', 'review', 'SKILL.md'), 'Review carefully.')
    return folder
  }
  const commit = () => {
    run('add', '.')
    run('commit', '-m', 'blueprints')
    run('push', 'origin', 'main')
  }
  const project = { name: 'Tea', path: projectPath, remoteUrl: repoUrl }
  const input = { projectPath, repoUrl, runner, baseRef: 'main', botSlug: 'otto' }
  return { run, add, commit, project, input, runner, git, root, bare }
}

function snapshot(path: string) {
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => join(file.parentPath, file.name)).sort()
    .map(file => [file, readFileSync(file)])
}

test('discovery and reading leave missing blobs and pack files alone in a partial clone', async t => {
  const { add, commit, project, input, runner, git, root, bare } = setup(t)
  add('otto')
  commit()
  git(bare, 'config', 'uploadpack.allowFilter', 'true')
  const path = join(root, 'partial')
  git(root, 'clone', '--no-local', '--filter=blob:none', '--no-checkout', repoUrl, path)
  const missing = () => git(path, 'rev-list', '--objects', '--missing=print', 'HEAD')
  const original = missing()
  assert.match(original, /^\?[0-9a-f]+$/m)
  const before = snapshot(path)
  assert.deepEqual(await listProjectBlueprints({ projects: [{ ...project, path }], runner }), [])
  assert.deepEqual(snapshot(path), before)
  await assert.rejects(readProjectBlueprint({ ...input, projectPath: path }))
  assert.equal(missing(), original)
  assert.deepEqual(snapshot(path), before)
})

test('lists committed bots in order and reads the requested branch without touching the checkout', async t => {
  const { run, add, commit, project, input, runner } = setup(t)
  const folder = add('otto')
  add('fern')
  writeFileSync(join(folder, 'README.md'), 'ignored')
  commit()
  run('switch', '-c', 'other')
  writeFileSync(join(folder, 'SOUL.md'), 'Other branch')
  run('commit', '-am', 'different soul')
  writeFileSync(join(folder, 'bot.json'), 'uncommitted')
  run('add', '.')
  writeFileSync(join(folder, 'mine'), 'untracked')
  const projects = [
    { ...project, baseRef: 'main' },
    { ...project, name: 'Apple', baseRef: 'main' },
    { ...project, path: folder }, { ...project, remoteUrl: null }
  ]
  const before = snapshot(project.path)
  const list = await listProjectBlueprints({ projects, runner, installedBotSlugs: ['otto'] })
  assert.deepEqual(list.map(item => [item.projectName, item.botSlug]), [
    ['Apple', 'fern'], ['Apple', 'otto'], ['Tea', 'fern'], ['Tea', 'otto']
  ])
  assert.deepEqual(list.at(-1), {
    projectName: 'Tea', projectPath: project.path, repoUrl, baseRef: 'main',
    botSlug: 'otto', botName: 'Reviewer', botAgent: 'codex', installedLocally: true,
    tools: ['review: review']
  })
  const bot = await readProjectBlueprint({ ...input, repoUrl: 'git@git.example.com:team/test' })
  assert.equal(bot.manifest.slug, 'otto')
  assert.equal(bot.files['SOUL.md'], 'Original\n')
  assert.equal(bot.files['skills/review/SKILL.md'], 'Review carefully.')
  assert.equal(bot.files['README.md'], undefined)
  assert.deepEqual(bot.tools, [{ kind: 'command', name: 'review', command: 'review' }])
  assert.equal((await readProjectBlueprint({ ...input, baseRef: 'other' })).soul, 'Other branch')
  assert.deepEqual(snapshot(project.path), before)
})

test('a colliding tag cannot shadow a local or remote branch', async t => {
  const { run, add, commit, input, project, runner } = setup(t)
  const folder = add('otto')
  commit()
  run('tag', 'main')
  writeFileSync(join(folder, 'SOUL.md'), 'Local branch')
  run('commit', '-am', 'new soul')
  assert.equal((await readProjectBlueprint(input)).soul, 'Local branch')
  assert.equal((await readProjectBlueprint({ ...input, baseRef: 'refs/tags/main' })).soul, 'Original\n')
  assert.equal((await listProjectBlueprints({ projects: [project], runner }))[0]?.baseRef, 'main')
  run('push', 'origin', 'HEAD:refs/heads/shared')
  run('tag', 'shared', 'HEAD~1')
  assert.equal((await readProjectBlueprint({ ...input, baseRef: 'shared' })).soul, 'Local branch')
})

test('rejects more than 200 files before spawning any blob readers', async t => {
  const { add, commit, input, project, runner } = setup(t)
  const folder = add('otto')
  for (let i = 0; i < 198; i++) writeFileSync(join(folder, 'skills', 'file-' + i), '')
  commit()
  let reads = 0
  const counting = {
    ...runner,
    run: (...args: Parameters<typeof runner.run>) => {
      if (args[0].args.includes('cat-file')) reads++
      return runner.run(...args)
    }
  }
  assert.deepEqual(await listProjectBlueprints({ projects: [project], runner: counting }), [])
  await assert.rejects(readProjectBlueprint({ ...input, runner: counting }), /unsafe bot blueprint/)
  assert.equal(reads, 0)
})

test('unsafe bots are rejected independently, including links stored in the Git tree', async t => {
  const { run, add, commit, project, input, runner } = setup(t)
  add('otto')
  add('Invalid')
  writeFileSync(join(add('index'), 'MEMORY.md'), 'secret')
  const memory = join(add('private'), 'memory')
  mkdirSync(memory)
  writeFileSync(join(memory, 'one'), 'secret')
  writeFileSync(join(add('nested'), 'skills', 'review', 'memory.md'), 'secret')
  writeFileSync(join(add('invalid'), 'bot.json'), '{}')
  writeFileSync(join(add('large'), 'SOUL.md'), 'a'.repeat(1024 * 1024 + 1))
  writeFileSync(join(add('binary'), 'SOUL.md'), Buffer.from([0xff]))
  add('link')
  commit()
  const oid = run('rev-parse', 'HEAD:.menagerie/bots/link/SOUL.md')
  run('update-index', '--cacheinfo', '120000,' + oid + ',.menagerie/bots/link/SOUL.md')
  run('commit', '-m', 'store link')
  const list = await listProjectBlueprints({ projects: [project], runner })
  assert.deepEqual(list.map(item => item.botSlug), ['otto'])
  for (const botSlug of ['index', 'private', 'nested', 'invalid', 'large', 'binary', 'link', '../otto', 'Invalid']) {
    await assert.rejects(readProjectBlueprint({ ...input, botSlug }), /unsafe bot blueprint/)
  }
  await assert.rejects(readProjectBlueprint({ ...input, baseRef: '--help' }))
  await assert.rejects(readProjectBlueprint({ ...input, repoUrl: repoUrl + '-other' }), /does not match/)
})

test('listProjectBlueprints redacts tool names and commands matching scanText and truncates Unicode safely', async t => {
  const { add, commit, project, runner } = setup(t)
  const folder = add('otto')
  const npmToken = ['npm', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
  // Prefix "long: " is 6 chars; 492 ASCII + 2-unit emoji crosses the 499-code-unit cut boundary.
  const longCommand = 'a'.repeat(492) + '🌿' + 'tail'
  writeFileSync(join(folder, 'bot.json'), JSON.stringify({
    schemaVersion: 1, slug: 'otto', name: 'Reviewer', agent: 'codex', purpose: 'Review code.',
    codeWork: null, effort: null, questions: null, model: null,
    tools: [
      { kind: 'command', name: 'review', command: `npx review ${npmToken}` },
      { kind: 'command', name: npmToken, command: 'npx safe' },
      { kind: 'command', name: 'long', command: longCommand }
    ]
  }))
  commit()
  const list = await listProjectBlueprints({ projects: [project], runner })
  assert.equal(list.length, 1)
  assert.equal(list[0]!.tools![0], 'review (command hidden)')
  assert.equal(list[0]!.tools![1], '[redacted]: npx safe')
  const truncated = list[0]!.tools![2]!
  assert.ok(truncated.length <= 500)
  assert.ok(truncated.endsWith('…'))
  assert.equal(/\p{Surrogate}/u.test(truncated), false)
  assert.equal(JSON.stringify(list).includes(npmToken), false)
})
