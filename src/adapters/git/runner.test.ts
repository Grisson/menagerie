import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { MenagerieError } from '../../core/model.ts'
import { createGitRunner, createProcessRunner, gitFailure } from './runner.ts'
import type { ExecRequest } from './runner.ts'

const NONE = { signal: null, onSpawn: null }
const SECRET = 'hunter2-not-a-real-secret'
// Git runs this through its own shell, which gives a real child process to wait for.
const SLEEP = ['-c', 'alias.nap=!sleep 30', 'nap']

const git = (args: string[], rest: Partial<ExecRequest> = {}): ExecRequest => ({
  command: 'git',
  args,
  env: {},
  cwd: tmpdir(),
  timeoutMs: 20_000,
  ...rest
})

function withEnv(t: TestContext, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    })
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('resolves for any exit code and passes arguments without a shell', async () => {
  const runner = createProcessRunner()
  const odd = '$(touch x) `id` "; echo'
  const shown = await runner.run(git(['-c', `menagerie.x=${odd}`, 'config', '--get', 'menagerie.x']), NONE)
  assert.deepEqual([shown.exitCode, shown.stdout], [0, `${odd}\n`])
  const failed = await runner.run(git(['no-such-command']), NONE)
  assert.notEqual(failed.exitCode, 0)
  assert.notEqual(failed.stderr, '')
})

test('passes input and returns exact bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'menagerie-git-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const input = Buffer.from([0, 255, 10, 13, 128])
  const exec = async (args: string[], rest: Partial<ExecRequest> = {}) =>
    (await createProcessRunner().exec(git(args, { cwd: dir, ...rest }), NONE)).stdout
  await exec(['init', '-q'])
  const id = (await exec(['hash-object', '-w', '--stdin'], { input })).toString().trim()
  assert.deepEqual(await exec(['cat-file', 'blob', id]), input)
})

test('never prompts, and ignores which repository Orca was started from', async (t) => {
  withEnv(t, { GIT_DIR: '/nowhere', GIT_INDEX_FILE: '/nowhere/index', GIT_TERMINAL_PROMPT: '1', GIT_TRACE: '1' })
  const show = 'alias.show-env=!echo "[$GIT_TERMINAL_PROMPT][$GIT_INDEX_FILE][$GIT_TRACE][$GIT_ASKPASS]"'
  const { stdout, stderr } = await createProcessRunner().run(
    git(['-c', show, 'show-env'], { env: { GIT_TERMINAL_PROMPT: '1' } }),
    NONE
  )
  assert.equal(stdout, '[0][][][]\n')
  assert.equal(stderr, '')
})

test('reports the pid, and cancelling stops the program and its children', async () => {
  const controller = new AbortController()
  const pids: number[] = []
  const running = createProcessRunner().run(git(SLEEP), {
    signal: controller.signal,
    onSpawn: (pid) => {
      pids.push(pid)
      setTimeout(() => controller.abort(), 100)
    }
  })
  await assert.rejects(running, { code: 'cancelled' })
  assert.equal(pids.length, 1)
  assert.equal(alive(pids[0] ?? 0), false)

  await assert.rejects(
    createProcessRunner().run(git(['--version']), { signal: controller.signal, onSpawn: () => assert.fail() }),
    { code: 'cancelled' }
  )
})

test('stops a program that takes too long, or that cannot be tracked', async () => {
  await assert.rejects(createProcessRunner().run(git(SLEEP, { timeoutMs: 100 }), NONE), {
    code: 'timeout',
    retryable: true
  })
  const onSpawn = () => {
    throw new Error(SECRET)
  }
  await assert.rejects(createProcessRunner().run(git(SLEEP), { signal: null, onSpawn }), (error: MenagerieError) => {
    assert.equal(error.code, 'internal')
    return !error.message.includes(SECRET)
  })
})

test('rejects instead of returning part of the output', async () => {
  const runner = createProcessRunner({ maxOutputBytes: 100 })
  await assert.rejects(runner.run(git(['help', '-a']), NONE), { code: 'git_failed' })
})

test('errors never repeat the command or what the program printed', async () => {
  const missing = createProcessRunner().run(git([SECRET], { cwd: join(tmpdir(), SECRET) }), NONE)
  await assert.rejects(missing, (error: MenagerieError) => {
    assert.ok(error instanceof MenagerieError)
    return error.code === 'git_failed' && !error.message.includes(SECRET)
  })
  for (const reason of ['Could not resolve host', 'Authentication failed', 'something else']) {
    const { message } = gitFailure('do it', `fatal: ${reason} for https://user:${SECRET}@example.com`)
    assert.ok(!message.includes(SECRET) && message.startsWith('Could not do it.'))
  }
  assert.equal(gitFailure('x', 'Could not resolve host').retryable, true)
  assert.equal(gitFailure('x', 'Authentication failed').retryable, false)
})

test('the port runs git and checks visibility through the same runner', async () => {
  const commands: string[] = []
  const port = createGitRunner({
    clock: { now: () => 7 },
    runner: {
      async run(request) {
        commands.push(`${request.command} ${request.args.includes('ls-remote') ? 'ls-remote' : request.args[0]}`)
        return { exitCode: 0, stdout: '', stderr: '' }
      }
    }
  })
  await port.run({ args: ['version'], cwd: null, timeoutMs: 1 }, NONE)
  const { visibility, checkedAt } = await port.checkVisibility('https://git.example.com/a/b', NONE)
  assert.deepEqual([visibility, checkedAt], ['public', 7])
  assert.deepEqual(commands, ['git version', 'git ls-remote'])
})
