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
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'menagerie-test-'))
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
  return { run, add, commit, project, input, runner }
}

function snapshot(path: string) {
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => join(file.parentPath, file.name)).sort()
    .map(file => [file, readFileSync(file)])
}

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
    botSlug: 'otto', botName: 'Reviewer', botAgent: 'codex', installedLocally: true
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
