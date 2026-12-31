import { inspectBackupFolder, updateBackupFolder } from './backup-folder.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync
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
  const advance = (text: string) => {
    writeFileSync(join(projectPath, 'notes'), text)
    git(projectPath, 'add', '.')
    git(projectPath, 'commit', '-m', text)
    git(projectPath, 'push', 'origin', 'main')
    return git(projectPath, 'rev-parse', 'HEAD')
  }
  const first = advance('first')
  const targetPath = join(root, 'parent', 'backup')
  const input = { targetPath, runner, repoUrl, branch: 'main' }
  const update = () => updateBackupFolder(input)
  const inspect = (expectedHeadCommit = first, sourceMirrorPath: string | null = null) => inspectBackupFolder({
    ...input, expectedRepoUrl: repoUrl, expectedBranch: 'main', expectedHeadCommit, sourceMirrorPath
  })
  return { root, projectPath, git, advance, input, targetPath, inspect, update }
}

function snapshot(path: string) {
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => join(file.parentPath, file.name)).sort()
    .map(file => [file, readFileSync(file)])
}

test('clones, checks a locally known tip, fast-forwards and leaves a synced folder untouched', async t => {
  const { advance, targetPath, inspect, update, git } = setup(t)
  assert.equal((await inspect()).state, 'not_created')
  assert.equal((await update()).state, 'up_to_date')
  const before = snapshot(targetPath)
  assert.equal((await inspect()).state, 'up_to_date')
  assert.equal((await update()).state, 'up_to_date')
  assert.deepEqual(snapshot(targetPath), before)
  const tip = advance('second')
  assert.equal((await inspect(tip)).state, 'diverged')
  assert.deepEqual(snapshot(targetPath), before)
  assert.equal((await update()).state, 'up_to_date')
  assert.equal(readFileSync(join(targetPath, 'notes'), 'utf8'), 'second')
  const next = advance('third')
  git(targetPath, 'fetch', 'origin')
  assert.equal((await inspect(next)).state, 'behind')
  assert.equal((await update()).state, 'up_to_date')
  assert.equal(git(targetPath, 'rev-parse', 'HEAD'), next)
})

test('the mirror proves ancestry without fetching into the visible checkout', async t => {
  const { projectPath, targetPath, update, advance, inspect, git } = setup(t)
  await update()
  const tip = advance('second')
  const before = snapshot(targetPath)
  const mirror = snapshot(projectPath)
  assert.equal((await inspect(tip, projectPath)).state, 'behind')
  assert.deepEqual(snapshot(targetPath), before)
  git(targetPath, 'commit', '--allow-empty', '-m', 'local')
  assert.equal((await inspect(tip, projectPath)).state, 'diverged')
  assert.deepEqual(snapshot(projectPath), mirror)
})

test('fast-forward overrides branch squash settings and leaves a clean index', async t => {
  const { targetPath, update, advance, git } = setup(t)
  await update()
  git(targetPath, 'config', 'branch.main.mergeOptions', '--squash')
  const tip = advance('second')
  assert.equal((await update()).state, 'up_to_date')
  assert.equal(git(targetPath, 'rev-parse', 'HEAD'), tip)
  assert.equal(git(targetPath, 'status', '--porcelain'), '')
})

for (const [scenario, state] of [
  ['detached rebase', 'dirty'],
  ['unstaged', 'dirty'], ['staged', 'dirty'], ['untracked', 'dirty'], ['ignored', 'dirty'], ['hidden', 'conflict'], ['MERGE_HEAD', 'dirty'],
  ['rebase-merge', 'dirty'], ['CHERRY_PICK_HEAD', 'dirty'], ['ahead', 'diverged'], ['diverged', 'diverged'],
  ['branch', 'conflict'], ['detached', 'conflict'], ['remote', 'conflict'], ['non-Git', 'conflict']
] as const) {
  test('inspection and update preserve every byte including Git metadata when ' + scenario, async t => {
    const { git, targetPath, inspect, update, advance } = setup(t)
    const run = (...args: string[]) => git(targetPath, ...args)
    if (scenario === 'non-Git') mkdirSync(targetPath, { recursive: true })
    else assert.equal((await update()).state, 'up_to_date')
    switch (scenario) {
      case 'unstaged': case 'staged': case 'ahead': case 'diverged':
        writeFileSync(join(targetPath, 'notes'), 'mine')
        if (scenario !== 'unstaged') run('add', 'notes')
        if (scenario === 'ahead' || scenario === 'diverged') run('commit', '-m', 'mine')
        break
      case 'hidden':
        run('update-index', '--assume-unchanged', 'notes')
        writeFileSync(join(targetPath, 'notes'), 'mine')
        break
      case 'ignored':
        mkdirSync(join(targetPath, '.git', 'info'), { recursive: true })
        writeFileSync(join(targetPath, '.git', 'info', 'exclude'), 'mine\n')
        writeFileSync(join(targetPath, 'mine'), 'private')
        break
      case 'untracked': case 'non-Git': writeFileSync(join(targetPath, 'mine'), 'private'); break
      case 'branch': run('switch', '-c', 'other'); break
      case 'detached': run('switch', '--detach'); break
      case 'detached rebase':
        run('switch', '--detach')
        mkdirSync(join(targetPath, '.git', 'rebase-merge'))
        break
      case 'remote': run('remote', 'set-url', 'origin', repoUrl + '-other'); break
      case 'rebase-merge': mkdirSync(join(targetPath, '.git', scenario)); break
      default: writeFileSync(join(targetPath, '.git', scenario), run('rev-parse', 'HEAD') + '\n')
    }
    const tip = scenario === 'ahead' ? undefined : advance('remote')
    const before = snapshot(targetPath)
    assert.equal((await inspect(tip)).state, state)
    assert.deepEqual(snapshot(targetPath), before)
    assert.equal((await update()).state, state)
    assert.deepEqual(snapshot(targetPath), before)
  })
}

test('cloning from a mirror restores origin and refuses a folder created mid-clone', async t => {
  const { input, projectPath, git, targetPath } = setup(t)
  assert.equal((await updateBackupFolder({ ...input, sourceMirrorPath: projectPath })).state, 'up_to_date')
  assert.equal(git(targetPath, 'config', 'remote.origin.url'), repoUrl)
  const other = targetPath + '-new'
  const runner = {
    ...input.runner,
    run: async (...args: Parameters<typeof input.runner.run>) => {
      if (args[0].args.includes('clone')) {
        mkdirSync(other)
        writeFileSync(join(other, 'mine'), 'mine')
      }
      return input.runner.run(...args)
    }
  }
  assert.equal((await updateBackupFolder({ ...input, runner, targetPath: other })).state, 'conflict')
  assert.equal(readFileSync(join(other, 'mine'), 'utf8'), 'mine')
})

test('refuses links at the target or in its parents', { skip: process.platform === 'win32' }, async t => {
  const { root, input, update, inspect } = setup(t)
  symlinkSync(root, join(root, 'parent'))
  assert.equal((await inspect()).state, 'conflict')
  assert.equal((await update()).state, 'conflict')
  symlinkSync(join(root, 'absent'), join(root, 'dangling'))
  assert.equal((await updateBackupFolder({ ...input, targetPath: join(root, 'dangling') })).state, 'conflict')
})

test('refuses a redirected FETCH_HEAD', { skip: process.platform === 'win32' }, async t => {
  const { root, targetPath, update, advance } = setup(t)
  assert.equal((await update()).state, 'up_to_date')
  advance('second')
  const mine = join(root, 'mine')
  writeFileSync(mine, 'private')
  symlinkSync(mine, join(targetPath, '.git', 'FETCH_HEAD'))
  assert.equal((await update()).state, 'conflict')
  assert.equal(readFileSync(mine, 'utf8'), 'private')
})
