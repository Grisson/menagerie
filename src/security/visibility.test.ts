import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GitResult } from '../core/ports.ts'
import { checkRepoVisibility, evaluatePrivatePushPolicy, inspectRepoVisibility } from './visibility.ts'
import type { CommandRunner } from './visibility.ts'

type Request = Parameters<CommandRunner['run']>[0]
type Answer = Partial<GitResult> | Error

const URL = 'https://github.com/acme/menagerie-private.git'
const OPTIONS = { signal: null, onSpawn: null }
const NO_GH = new Error('spawn gh ENOENT')
const PROMPT = {
  exitCode: 128,
  stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled\n"
}
const OFFLINE = {
  exitCode: 128,
  stderr: "fatal: unable to access 'https://github.com/x/': Could not resolve host: github.com\n"
}
const gh = (isPrivate: unknown, visibility: unknown) => ({
  stdout: JSON.stringify({ isPrivate, visibility })
})

function setup(git: Answer, ghAnswer: Answer = NO_GH) {
  const requests: Request[] = []
  const runner: CommandRunner = {
    async run(request) {
      requests.push(request)
      const answer = request.command === 'git' ? git : ghAnswer
      if (answer instanceof Error) throw answer
      return { exitCode: 0, stdout: '', stderr: '', ...answer }
    }
  }
  return { requests, deps: { runner, clock: { now: () => 1234 } } }
}

async function inspect(git: Answer, ghAnswer?: Answer, url = URL) {
  const { requests, deps } = setup(git, ghAnswer)
  const report = await inspectRepoVisibility(url, deps, OPTIONS)
  assert.equal(report.result.checkedAt, 1234)
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report)
  return { requests, report, visibility: report.result.visibility }
}

test('an anonymous read that works means public, without asking gh', async () => {
  const { requests, visibility } = await inspect({ exitCode: 0 }, gh(true, 'PRIVATE'))
  assert.equal(visibility, 'public')
  assert.equal(requests.length, 1)
})

test('reads without any credentials or prompts', async () => {
  const [request] = (await inspect(PROMPT)).requests
  assert.ok(request)
  assert.equal(request.command, 'git')
  assert.deepEqual(request.args.slice(0, 2), ['-c', 'credential.helper='])
  assert.deepEqual(request.args.slice(-4), ['ls-remote', '--', URL, 'HEAD'])
  assert.equal(request.env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(request.env.GIT_ASKPASS, '')
  assert.equal(request.env.GIT_CONFIG_GLOBAL, '/dev/null')
  assert.equal(request.env.HOME, '/dev/null')
  assert.ok(request.timeoutMs > 0)
})

test('a request for credentials means auth_required', async () => {
  for (const stderr of [
    PROMPT.stderr,
    `fatal: unable to access '${URL}/': The requested URL returned error: 401`,
    `fatal: Authentication failed for '${URL}/'`
  ]) {
    const { visibility, report } = await inspect({ exitCode: 128, stderr })
    assert.equal(visibility, 'auth_required', stderr)
    assert.equal(report.confirmedPrivate, false)
  }
})

test('network and tool failures are unknown, never private', async () => {
  for (const answer of [
    OFFLINE,
    { exitCode: 128, stderr: "fatal: unable to access 'https://x/': Connection timed out" },
    { exitCode: 128, stderr: 'fatal: unable to access: Received HTTP code 403 from proxy after CONNECT' },
    { exitCode: 128, stderr: "fatal: unable to access 'https://x/': The requested URL returned error: 503" },
    { exitCode: 128, stderr: "fatal: repository 'https://x/' not found" },
    { exitCode: 1, stderr: '' },
    new Error('timed out')
  ]) {
    assert.equal((await inspect(answer)).visibility, 'unknown', JSON.stringify(answer))
  }
  assert.equal((await inspect(OFFLINE, gh(true, 'PRIVATE'))).visibility, 'unknown')
})

test('a refusal without a sign-in request is unknown and cannot be confirmed away', async () => {
  for (const stderr of [
    `fatal: unable to access '${URL}/': The requested URL returned error: 403`,
    `remote: Authentication failed for '${URL}/'\nfatal: unable to access '${URL}/': The requested URL returned error: 403`,
    `remote: could not read Username for 'https://github.com'\nfatal: the remote end hung up`,
    `fatal: unable to access '${URL}/': The requested URL returned error: 407`,
    "fatal: could not read Username for 'https://proxy.example.com': terminal prompts disabled",
    'error: HTTP 403'
  ]) {
    for (const answer of [NO_GH, gh(true, 'PRIVATE')]) {
      const { report } = await inspect({ exitCode: 128, stderr }, answer)
      assert.equal(report.result.visibility, 'unknown', stderr)
      const decision = evaluatePrivatePushPolicy(report, true)
      assert.deepEqual([decision.decision, decision.code], ['refuse', 'repo_visibility_unknown'])
    }
  }
})

test('gh can prove a repository public or private', async () => {
  for (const git of [PROMPT, OFFLINE]) {
    for (const answer of [gh(false, 'PRIVATE'), gh(true, 'PUBLIC'), gh(false, null), gh(null, 'public')]) {
      assert.equal((await inspect(git, answer)).visibility, 'public')
    }
  }
  const { report, requests } = await inspect(PROMPT, gh(true, 'PRIVATE'))
  assert.equal(report.result.visibility, 'auth_required')
  assert.equal(report.confirmedPrivate, true)
  assert.deepEqual(requests[1]?.args, [
    'repo', 'view', 'acme/menagerie-private', '--json', 'visibility,isPrivate'
  ])
  assert.equal(requests[1]?.env.GH_HOST, 'github.com')
})

test('falls back to the anonymous read when gh has no clear answer', async () => {
  for (const answer of [
    NO_GH,
    { exitCode: 4, stderr: 'To get started with GitHub CLI, please run: gh auth login' },
    { stdout: 'not json' },
    { stdout: 'null' },
    { stdout: '{}' },
    gh(true, 'INTERNAL')
  ]) {
    const { report } = await inspect(PROMPT, answer)
    assert.equal(report.result.visibility, 'auth_required')
    assert.equal(report.confirmedPrivate, false)
  }
})

test('checks SSH addresses over anonymous HTTPS', async () => {
  for (const [url, expected, commands] of [
    ['git@github.com:acme/teapot.git', 'https://github.com/acme/teapot.git', 2],
    ['ssh://git@ssh.github.com:443/acme/teapot.git', 'https://github.com/acme/teapot.git', 2],
    ['ssh://git@git.example.com:2222/acme/teapot', 'https://git.example.com/acme/teapot', 1]
  ] as const) {
    const { requests } = await inspect(PROMPT, NO_GH, url)
    assert.equal(requests[0]?.args.at(-2), expected)
    assert.equal(requests.length, commands)
  }
})

test('refuses unsafe addresses without running anything or repeating them', async () => {
  for (const url of ['https://user:hunter2@github.com/a/b', 'ext::sh -c hunter2', '--upload-pack=hunter2', '']) {
    const { requests, report, visibility } = await inspect({ exitCode: 0 }, NO_GH, url)
    assert.equal(visibility, 'unknown')
    assert.equal(requests.length, 0)
    assert.ok(!JSON.stringify(report).includes('hunter2'))
  }
})

test('results never quote command output', async () => {
  for (const answer of [
    { exitCode: 128, stderr: 'Authentication failed hunter2' },
    { exitCode: 1, stderr: 'hunter2' },
    new Error('hunter2')
  ]) {
    assert.ok(!JSON.stringify((await inspect(answer, answer)).report).includes('hunter2'))
  }
})

test('checkRepoVisibility returns exactly the shared result', async () => {
  const result = await checkRepoVisibility(URL, setup(PROMPT).deps, OPTIONS)
  assert.deepEqual(Object.keys(result).sort(), ['checkedAt', 'detail', 'visibility'])
})

test('push policy refuses public and unknown even when the user confirms', () => {
  const decide = (visibility: string, confirmedPrivate: boolean, user: boolean) => {
    const result = { visibility: visibility as 'public', detail: null, checkedAt: 0 }
    const decision = evaluatePrivatePushPolicy({ result, confirmedPrivate }, user)
    assert.match(decision.message, /^[A-Z].*\.$/)
    return [decision.decision, decision.code]
  }
  for (const confirmed of [true, false]) {
    for (const user of [true, false]) {
      assert.deepEqual(decide('public', confirmed, user), ['refuse', 'repo_public'])
      assert.deepEqual(decide('unknown', confirmed, user), ['refuse', 'repo_visibility_unknown'])
      assert.deepEqual(decide('surprise', confirmed, user), ['refuse', 'repo_visibility_unknown'])
    }
  }
  assert.deepEqual(decide('auth_required', false, false), ['confirm', null])
  assert.deepEqual(decide('auth_required', false, true), ['allow', null])
  assert.deepEqual(decide('auth_required', true, false), ['allow', null])
})
