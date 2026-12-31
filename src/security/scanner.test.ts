import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { MenagerieError } from '../core/model.ts'
import {
  assertNoSecrets,
  scanCommand,
  scanDiff,
  scanFile,
  scanFileName,
  scanFiles,
  scanRemoteUrl,
  scanText,
  scanTool,
  scanToolUrl
} from './scanner.ts'
import type { SecretFinding, SecretRule } from './scanner.ts'

// Every secret here is made up, and put together at run time so that this file holds none.
const BODY = ['FakeFk9qTz3', 'WmB7xRv2LpN8', 'sJd4HcY6gUa1Eo'].join('')
const GITHUB = `gh${'p_'}${BODY}`
const PEM = (type = '') => `-----BEGIN ${type}PRIVATE${' KEY'}-----`
const PASSWORD = 'hunter2'

const FORMATS: [SecretRule, string][] = [
  ...['ghp', 'gho', 'ghu', 'ghs', 'ghr'].map((kind): [SecretRule, string] => ['github-token', `${kind}_${BODY}`]),
  ['github-token', `github${'_pat_'}11${BODY}`],
  ['anthropic-key', `sk${'-ant-'}api03-${BODY}`],
  ['openai-key', `sk${'-proj-'}${BODY}`],
  ['openai-key', `sk${'-'}${BODY}`],
  ['google-key', `AI${'za'}${BODY.slice(0, 35)}`],
  ['aws-key', `AK${'IA'}FAKEFAKEFAKE1234`],
  ['slack-token', `xo${'xb-'}1234567890-${BODY}`],
  ['slack-token', `https://hooks.slack${'.com/services/'}T000FAKE/B000FAKE/${BODY}`],
  ['stripe-key', `sk${'_live_'}${BODY}`],
  ['stripe-key', `rk${'_test_'}${BODY}`],
  ['service-token', `glpat${'-'}${BODY}`],
  ['jwt', `ey${'J'}hbGciOiJub25lIn0.ey${'J'}zdWIiOiJmYWtlIn0.${BODY}`]
]

/** Every finding is well formed, and nothing anywhere repeats a secret or a recognizable part. */
function noLeak(findings: SecretFinding[], ...secrets: string[]): void {
  assert.ok(findings.length > 0, 'expected a finding')
  let message = ''
  assert.throws(
    () => assertNoSecrets(findings),
    (error: unknown) => {
      assert.ok(error instanceof MenagerieError)
      message = `${error.message} ${error.stack} ${JSON.stringify(error.toInfo())}`
      return true
    }
  )
  const output = `${JSON.stringify(findings)} ${message}`
  for (const secret of [...secrets, BODY.slice(0, 10)]) {
    assert.ok(!output.includes(secret), 'a secret was repeated in the output')
  }
  for (const item of findings) {
    assert.deepEqual(Object.keys(item), ['path', 'line', 'rule', 'message'])
    assert.deepEqual(JSON.parse(JSON.stringify(item)), item)
  }
}

const rules = (findings: SecretFinding[]) => findings.map((item) => item.rule)

test('finds every token format in every kind of file, without repeating it', () => {
  for (const [rule, secret] of FORMATS) {
    for (const path of ['SOUL.md', 'MEMORY.md', 'memory/notes.md', 'skills/a/SKILL.md', 'bot.json']) {
      const findings = scanText(path, `first\nuse ${secret} here\n`)
      assert.ok(rules(findings).includes(rule), rule)
      assert.ok(findings.every((item) => item.path === path && item.line === 2))
      noLeak(findings, secret)
    }
  }
})

test('finds private keys', () => {
  for (const type of ['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED ']) {
    const findings = scanText('MEMORY.md', `a\nb\n${PEM(type)}\n${BODY}\n-----END`)
    assert.deepEqual(findings.map((item) => [item.rule, item.line]), [['private-key', 3]])
    noLeak(findings, BODY)
  }
})

test('finds passwords, cookies, headers and addresses with credentials', () => {
  for (const [rule, text, secret] of [
    ['cookie', `opencodeSessionCookie=${PASSWORD}`, PASSWORD],
    ['cookie', `{"opencodeSessionCookie": "${BODY}"}`, BODY],
    ['cookie', `Cookie: theme=dark; sid=${BODY}`, BODY],
    ['cookie', `Set-Cookie: sid=${BODY}; HttpOnly`, BODY],
    ['auth-header', `Authorization: Bearer ${BODY}`, BODY],
    ['auth-header', `Authorization: Basic ${BODY}`, BODY],
    ['auth-header', `"authorization": "Bearer ${BODY}"`, BODY],
    ['auth-header', `send bearer ${BODY}`, BODY],
    ['credential-url', `see https://demo:${PASSWORD}@example.com/x`, PASSWORD],
    ['credential-url', `postgres://demo:${PASSWORD}@db/x`, PASSWORD],
    ['credential-url', `https://${BODY}@example.com/x`, BODY],
    ['secret-assignment', `api_key=${PASSWORD}`, PASSWORD],
    ['secret-assignment', `OPENAI_API_KEY="${PASSWORD}"`, PASSWORD],
    ['secret-assignment', `export DB_PASS=${PASSWORD}`, PASSWORD],
    ['secret-assignment', `token = '${PASSWORD}'`, PASSWORD],
    ['secret-assignment', `password: ${PASSWORD}`, PASSWORD],
    ['secret-assignment', 'password: swordfish', 'swordfish'],
    ['secret-assignment', 'password=swordfish', 'swordfish'],
    ['secret-assignment', '"password": "correct horse battery"', 'correct horse'],
    ['secret-assignment', `**Password:** ${PASSWORD}`, PASSWORD],
    ['secret-assignment', `The password is \`${PASSWORD}\`.`, PASSWORD],
    ['secret-assignment', `{"clientSecret":"${PASSWORD}"}`, PASSWORD],
    ['secret-assignment', `"{\\"token\\":\\"${PASSWORD}\\"}"`, PASSWORD],
    ['secret-assignment', `secret: |\n  ${PASSWORD}`, PASSWORD],
    ['secret-assignment', `"token":\n  "${PASSWORD}"`, PASSWORD],
    ['secret-assignment', `https://x.example/?a=1&token=$TOKEN&secret=${PASSWORD}`, PASSWORD],
    ['secret-assignment', `TOKEN=\${TOKEN:-${PASSWORD}}`, PASSWORD],
    ['secret-assignment', `auth_token => "${PASSWORD}"`, PASSWORD],
    ['secret-assignment', `<password>${PASSWORD}</password>`, PASSWORD],
    ['secret-assignment', `secret_key_base: ${BODY}`, BODY],
    ['secret-assignment', `"tokens": ["${BODY}"]`, BODY],
    ['secret-assignment', `| password | ${BODY} |`, BODY],
    ['secret-assignment', `AWS_SECRET_ACCESS_KEY=${BODY}`, BODY],
    ['secret-assignment', `https://x.example/?key=${BODY}`, BODY],
    ['secret-assignment', `run --password ${PASSWORD}`, PASSWORD],
    ['secret-assignment', `curl -u demo:${PASSWORD} https://x.example`, PASSWORD]
  ] as [SecretRule, string, string][]) {
    const findings = scanText('SOUL.md', text)
    assert.ok(rules(findings).includes(rule), `${rule}: ${text}`)
    noLeak(findings, secret)
  }
})

test('finds short, letters-only and adjoining secrets', () => {
  const mixed = ['QwErTy', 'UiOpAs', 'DfGhJk'].join('')
  const lower = ['qzwxec', 'rvtbyn', 'umikol'].join('')
  for (const [rule, text, secret] of [
    ['credential-url', 'https://abc@git.example.com/x', 'abc@'],
    ['credential-url', 'https://a:b@git.example.com/x', 'a:b'],
    ['credential-url', 'https://abc:@git.example.com/x', 'abc:'],
    ['cookie', 'Cookie: sid=q7Zt9L', 'q7Zt9L'],
    ['cookie', 'Cookie: sid=qzwxec', 'qzwxec'],
    ['cookie', 'Set-Cookie: session=qzwxec; Path=/', 'qzwxec'],
    ['cookie', 'session=qzwxec', 'qzwxec'],
    ['cookie', 'sessionid=q7Zt9L', 'q7Zt9L'],
    ['cookie', 'sessionCookie: qzwxec', 'qzwxec'],
    ['auth-header', `Bearer ${lower}`, lower],
    ['auth-header', `Bearer ${mixed}`, mixed],
    ['auth-header', `Authorization: Bearer ${lower}`, lower],
    ['auth-header', 'Authorization: Bearer qzw', 'qzw'],
    ['auth-header', 'Bearer authSyntheticDemoValue', 'authSyntheticDemoValue'],
    ['auth-header', 'Authorization: Bearer authenticSynthetic', 'authenticSynthetic'],
    ['cookie', 'Cookie: custom=abc123; theme=$THEME', 'abc123'],
    ['cookie', 'Cookie: theme=$THEME; custom=abc123; lang=$LANG', 'abc123'],
    ['cookie', 'Cookie: flag; custom=abc123', 'abc123'],
    ['cookie', 'Cookie: a=$A;custom="abc123";b=$B', 'abc123'],
    ['cookie', 'see the Cookie: header, e.g. Cookie: custom=abc123; b=$B', 'abc123'],
    ['cookie', "curl -H 'Cookie: custom=abc123; theme=$THEME' https://x.example", 'abc123'],
    ['cookie', 'curl -b "custom=abc123; theme=$THEME" https://x.example', 'abc123'],
    ['cookie', 'document.cookie = "custom=abc123; path=/"', 'abc123'],
    ...['sk-proj-', 'sk-svcacct-', 'sk-'].map((start) => ['openai-key', `prefix${start}Ab1cDe_-Fg2hIj-Kl3mNo_Pq4rSt`, 'Ab1cDe_-Fg2hIj']),
    ['openai-key', 'prefix' + 'sk-proj-' + 'AbCdEf_-GhIjKl-MnOpQr', 'AbCdEf_-GhIjKl'],
    ['anthropic-key', `prefixsk${'-ant-'}api03-Ab1cDe_-Fg2hIj`, 'Ab1cDe_-Fg2hIj'],
    ['github-token', 'prefix' + 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWx', 'AbCdEfGhIjKl'],
    ['stripe-key', `prefixsk${'_live_'}AbCdEfGhIjKl`, 'AbCdEfGhIjKl'],
    ['secret-assignment', `"Authorization": "${lower}"`, lower],
    ['secret-assignment', `key=${mixed}`, mixed],
    ['secret-assignment', `key: ${lower}`, lower],
    ['secret-assignment', `signature = "${mixed}"`, mixed],
    ['secret-assignment', `api_key: ${mixed}`, mixed],
    ['secret-assignment', `demo --token ${lower}`, lower],
    ...FORMATS.map(([kind, token]) => [kind, `text${token}`, token]),
    ...FORMATS.map(([kind, token]) => [kind, `9${token}`, token]),
    ...FORMATS.map(([kind, token]) => [kind, `text_${token}`, token])
  ] as [SecretRule, string, string][]) {
    const findings = scanText('SOUL.md', `before\n${text}\nafter`)
    assert.ok(findings.some((item) => item.rule === rule && item.line === 2), `${rule}: ${text}`)
    noLeak(findings, secret)
  }
})

test('finds a made-up word that is pronounceable but too varied', () => {
  const word = ['Zepquna', 'Voxridel', 'Maktyu'].join('')
  const findings = scanText('SOUL.md', `before\nkey=${word}\nafter`)
  assert.deepEqual(findings.map((item) => [item.line, item.rule]), [[2, 'secret-assignment']])
  noLeak(findings, word)
  const added = scanDiff(change('SOUL.md', '@@ -1 +1,2 @@', ' before', `+key=${word}`).join('\n'))
  assert.deepEqual(added.map((item) => [item.path, item.line, item.rule]), [['SOUL.md', 2, 'secret-assignment']])
  noLeak(added, word)
  // Readable names and paths stay clean.
  for (const value of [
    'userProfileSettings', 'defaultWorkspaceConfiguration', 'organizationSubscriptionIdentifier',
    'ArrowDownAndShiftKeyPress', 'quarterly-budget-review-with-finance',
    'bots/fern/blueprint/skills/watering/SKILL.md'
  ]) {
    assert.deepEqual(scanText('SOUL.md', `key=${value}`), [], value)
  }
})

test('sees through escapes, encodings and invisible characters', () => {
  const bytes = (text: string) => btoa(text)
  const utf16 = [...`token ${GITHUB}`].map((char) => `${char}\0`).join('')
  for (const findings of [
    scanText('bot.json', `{"x": "\\u0067${GITHUB.slice(1)}"}`),
    scanText('SOUL.md', `${GITHUB.slice(0, 8)}\u200b${GITHUB.slice(8)}`),
    scanText('SOUL.md', `https://x.example/?q=%67${GITHUB.slice(1)}`),
    scanFile({ path: 'skills/a/x', encoding: 'base64', content: bytes(GITHUB) }),
    scanFile({ path: 'skills/a/x', encoding: 'base64', content: bytes(utf16) })
  ]) {
    assert.ok(rules(findings).includes('github-token'))
    noLeak(findings, GITHUB, GITHUB.slice(1))
  }
})

test('leaves ordinary text, references and code alone', () => {
  for (const text of [
    'Waters the imaginary plants.',
    'The token is stored in the keychain. Your password is important.',
    'Token: ask the user for it. Secrets: never write them down.',
    'max_tokens: 200000\necho $token | base64\nmonkey: banana\nkeyboard = qwerty',
    'API_KEY=$API_KEY token=${TOKEN} password=%PASSWORD% key={{ key }}',
    'curl -H "Authorization: Bearer $TOKEN" https://x.example/?token=$TOKEN&page=2',
    'https://$USER:$PASS@example.com and git@git.example.com:acme/teapot.git',
    'api_key=<your-api-key>\ntoken: YOUR_TOKEN\npassword: "********"',
    'const token = process.env.TOKEN;\nconst password = getPassword();\nif (token === other) {}',
    'type Login = { token: string; password: string | null }',
    '{"password": null, "token": "", "secret": "string"}',
    '"password": "Enter your password"',
    'docker run -u 1000:1000 demo',
    'Bearer authentication and basic authentication differ.',
    'Cookie: a small baked snack.',
    'cacheKey: userProfileSettings\nkey = defaultWorkspaceConfiguration\nkey: path/to/some/folder',
    'The risk-assessment-framework-overview and task-management-system-notes files.',
    'run disk_test_configuration and laughs_at_everything_in_the_garden',
    'Cookie: theme=$THEME; lang=${LANG}; consent=true',
    'Set-Cookie: sid=$SID; Path=/; Max-Age=3600; SameSite=Lax',
    'const cookie = readCookie(); const limit=5; cookie = other; x=1',
    'Use task-T3-security-review-notes, task-2024-planning-for-the-team and disk-usage-by-folder.',
    'Bearer authentication, bearer authorization, bearer auth.',
    'Bearer tokens expire. A bearer certificate is old. Basic understanding of JavaScript. Basic responsibilities.',
    'http://localhost:3000/@demo and https://example.com/@demo/post and mail demo@example.com',
    'https://$TOKEN@example.com https://<token>@example.com https://${TOKEN}@example.com',
    'Session: 2026-12-31\nconst session = boto3.Session()\nlet sessionId = createId();',
    'Pass --token to sign in, or --password for a prompt.',
    `commit ${'a1b2c3d4'.repeat(5)} sha256:${'0f'.repeat(32)}`
  ]) {
    assert.deepEqual(scanText('SOUL.md', text), [], text)
  }
})

test('the example files are clean', () => {
  const root = new URL('../../test/fixtures/', import.meta.url)
  const paths = (readdirSync(root, { recursive: true }) as string[])
    .map((path) => path.replaceAll('\\', '/'))
    .filter((path) => /\.(?:md|json)$/.test(path))
  assert.ok(paths.length > 10)
  const files = paths.map((path) => ({
    path,
    encoding: 'utf8' as const,
    content: readFileSync(new URL(path, root), 'utf8')
  }))
  assert.deepEqual(scanFiles(files), [])
  assert.doesNotThrow(() => assertNoSecrets([]))
})

test('checks file names and hides secrets in reported paths', () => {
  assert.deepEqual(rules(scanFileName('skills/a/.env')), ['secret-file'])
  assert.deepEqual(rules(scanFileName('skills/a/server.pem')), ['secret-file'])
  for (const path of ['MEMORY.md', 'AGENTS.md', 'memory/cactus.md']) assert.deepEqual(scanFileName(path), [])
  const named = scanFileName(`memory/${GITHUB}.md`)
  assert.deepEqual(named.map((item) => item.path), ['[redacted]'])
  noLeak(named, GITHUB)
  noLeak(scanText(`memory/${GITHUB}.md`, `password=${PASSWORD}`), GITHUB, PASSWORD)
  noLeak(scanText(`https://demo:${PASSWORD}@x.example/a`, `password=${PASSWORD}`), PASSWORD)
})

test('a secret with a slash in it never survives in a path', () => {
  const tail = 'SuffixPart99'
  for (const path of [
    `skills/password=${PASSWORD}/${tail}`,
    `https://demo:${PASSWORD}/${tail}@x.example/a`,
    `https://demo:${PASSWORD}/${tail}@x.example`,
    `api_key: ${PASSWORD}/${tail}`,
    `demo --token ${PASSWORD}/${tail}`,
    `skills/${GITHUB}/${tail}`,
    `Authorization: Bearer ${PASSWORD}/${tail}`,
    `skills\\password\\u003d${PASSWORD}/${tail}`
  ]) {
    const forged = [{ path, line: 1, rule: 'jwt' as const, message: path }]
    assert.throws(
      () => assertNoSecrets(forged),
      (error: unknown) => error instanceof MenagerieError && !error.message.includes(tail) && !error.message.includes(PASSWORD)
    )
    for (const findings of [
      scanText(path, `password=${PASSWORD}`),
      scanFile({ path, encoding: 'utf8', content: `password=${PASSWORD}` }),
      scanFile({ path, encoding: 'base64', content: '?' }),
      scanCommand(path, `demo --token ${PASSWORD}/${tail}`),
      scanToolUrl(path, `https://demo:${PASSWORD}/${tail}@x.example`),
      scanTool(path, { kind: 'command', name: 'demo', command: `env API_KEY=${PASSWORD}/${tail} demo` }),
      scanRemoteUrl(path, `https://demo:${PASSWORD}/${tail}@x.example`),
      scanDiff(change(path, '@@ -0,0 +1 @@', `+password=${PASSWORD}/${tail}`).join('\n'))
    ]) {
      noLeak(findings, PASSWORD, tail)
      assert.ok(findings.every((item) => item.path === '[redacted]'))
    }
  }
  // Ordinary paths are still named.
  for (const path of ['bots/fern/blueprint/skills/a b/caf\u00e9.md', 'skills/@example/read-me_2.md', 'skills/internationalization-guidelines/SKILL.md']) {
    assert.deepEqual(scanText(path, `password=${PASSWORD}`).map((item) => item.path), [path])
  }
})

test('a path that repeats a secret found in the contents is hidden', () => {
  const phrase = 'DemoPhrase9'
  const path = `skills/${phrase}/note.md`
  const text = (content: string, encoding: 'utf8' | 'base64' = 'utf8') => ({ path, encoding, content })
  const other = { path: 'skills/other.md', encoding: 'utf8' as const, content: 'password=Unrelated77' }
  for (const findings of [
    scanText(path, `password=${phrase}`),
    scanText(path, `password: "${phrase}!"`),
    scanText(path, `Authorization: Bearer ${phrase}`),
    scanText(path, `"Authorization": "Bearer ${phrase}"`),
    scanText(path, `Cookie: sid=${phrase}; theme=dark`),
    scanText(path, `https://demo:${phrase}@x.example`),
    scanText(path, `password=Demo\\u0050hrase9`),
    scanText(`skills/${phrase.toLowerCase()}/note.md`, `password=${phrase}`),
    scanText(`skills/my-${phrase}-old.md`, `password=${phrase}`),
    scanFile(text(`password=${phrase}`)),
    scanFile(text(btoa(`password=${phrase}`), 'base64')),
    scanFiles([{ ...text('token: Unrelated77') }, { ...other, content: `password=${phrase}` }]),
    scanCommand(path, `demo --token ${phrase}`),
    scanCommand(path, ['demo', '--password', phrase]),
    scanTool(path, { kind: 'url', name: 'demo', url: `https://x.example/?api_key=${phrase}` }),
    scanToolUrl(path, `https://${phrase}@x.example/mcp`),
    scanRemoteUrl(path, `https://${phrase}@x.example/a/b`),
    scanDiff(change(path, '@@ -0,0 +1 @@', `+password=${phrase}`).join('\n')),
    scanDiff(commit(`password=${phrase}`, ...change(path, '@@ -0,0 +1 @@', '+token=Unrelated77'))),
    scanDiff([...change(path, '@@ -0,0 +1 @@', '+token=Unrelated77'), ...change('b.md', '@@ -0,0 +1 @@', `+password=${phrase}`)].join('\n'))
  ]) {
    noLeak(findings, phrase, phrase.toLowerCase(), 'Unrelated77')
  }
  // Others in the same scan keep their names.
  const mixed = scanFiles([text(`password=${phrase}`), other])
  assert.deepEqual(mixed.map((item) => item.path), ['[redacted]', 'skills/other.md'])
  assert.deepEqual(scanText('skills/private/key.md', `${PEM()}\n${BODY}`).map((item) => item.path), ['skills/private/key.md'])
})

test('errors stay clean even for findings a caller made', () => {
  const forged = { path: `a/${GITHUB}`, line: 1, rule: GITHUB as SecretRule, message: GITHUB }
  assert.throws(
    () => assertNoSecrets([forged]),
    (error: unknown) => error instanceof MenagerieError && !error.message.includes(GITHUB)
  )
})

test('content that cannot be read is a finding', () => {
  for (const findings of [
    scanFile({ path: 'skills/x', encoding: 'base64', content: '?' }),
    ...[null, undefined, 0, 1234, true, ['QUJD']].map((content) =>
      scanFile({ path: 'skills/x', encoding: 'base64', content: content as never })
    ),
    scanFile({ path: 'skills/x', encoding: 'zip' as never, content: '' }),
    scanFile({ path: 'skills/x', encoding: 'utf8', content: null as never }),
    scanCommand('tools', [1] as never),
    scanCommand('tools', null as never),
    scanDiff(undefined as never),
    scanTool('tools', { kind: 'other', name: 'x' } as never),
    scanRemoteUrl('origin', '/srv/teapot.git')
  ]) {
    assert.ok(rules(findings).includes('unscannable'))
    noLeak(findings)
  }
})

test('checks MCP tools', () => {
  const url = (value: string) => scanTool('tools.demo', { kind: 'url', name: 'demo', url: value })
  const command = (value: string) => scanTool('tools.demo', { kind: 'command', name: 'demo', command: value })
  for (const [findings, secret] of [
    [url(`https://demo:${PASSWORD}@mcp.example.com/`), PASSWORD],
    [url(`https://${PASSWORD}@mcp.example.com/`), PASSWORD],
    [url(`https://mcp.example.com/?api_key=${PASSWORD}`), PASSWORD],
    [url(`https://mcp.example.com/s/${BODY}/mcp`), BODY],
    [command(`env DEMO_API_KEY=${PASSWORD} demo`), PASSWORD],
    [command(`demo --token ${PASSWORD}`), PASSWORD],
    [command(`demo ${GITHUB}`), GITHUB],
    [scanCommand('tools.demo', ['demo', '--token', PASSWORD]), PASSWORD],
    [scanCommand('tools.demo', ['demo', '--header', `Authorization: Bearer ${BODY}`]), BODY]
  ] as const) {
    noLeak(findings, secret)
  }
  assert.deepEqual(url('https://mcp.example.com/mcp?project_ref=teapot'), [])
  assert.deepEqual(scanToolUrl('t', 'https://mcp.example.com/123e4567-e89b-12d3-a456-426614174000'), [])
  assert.deepEqual(command('npx -y @example/server --port 8080'), [])
  assert.deepEqual(command('env DEMO_TOKEN=$DEMO_TOKEN demo'), [])
})

test('checks Git remotes', () => {
  for (const url of ['https://git.example.com/acme/teapot.git', 'git@git.example.com:acme/teapot.git']) {
    assert.deepEqual(scanRemoteUrl('origin', url), [])
  }
  for (const [url, secret] of [
    [`https://demo:${PASSWORD}@git.example.com/a/b`, PASSWORD],
    [`https://${GITHUB}@github.com/a/b`, GITHUB],
    [`https://${PASSWORD}@github.com/a/b`, PASSWORD],
    [`ssh://git:${PASSWORD}@git.example.com/a/b`, PASSWORD]
  ] as const) {
    const findings = scanRemoteUrl('origin', url)
    assert.ok(rules(findings).some((rule) => rule === 'credential-url' || rule === 'github-token'))
    noLeak(findings, secret)
  }
})

const commit = (message: string, ...body: string[]) =>
  [`commit ${'a'.repeat(40)}`, 'Author: Demo <demo@example.com>', '', `    ${message}`, '', ...body].join('\n')
const change = (path: string, ...hunk: string[]) => [
  `diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`, ...hunk
]

test('finds a secret added in one unpushed commit and removed in the next', () => {
  const log = [
    commit('Clean up', ...change('MEMORY.md', '@@ -5,2 +5 @@', ' keep', `-token=${PASSWORD}`)),
    commit('Add notes', ...change('MEMORY.md', '@@ -5 +5,2 @@ heading', ' keep', `+token=${PASSWORD}`))
  ].join('\n')
  const findings = scanDiff(log)
  assert.deepEqual(findings.map((item) => [item.path, item.line, item.rule]), [['MEMORY.md', 6, 'secret-assignment']])
  noLeak(findings, PASSWORD)
})

test('removing a secret is never blocked', () => {
  const removed = change('SOUL.md', '@@ -1,2 +1,2 @@', `-${GITHUB}`, '+clean', ' end', '\\ No newline at end of file')
  assert.deepEqual(scanDiff(commit('Remove it', ...removed)), [])
  const deleted = [
    'diff --git a/.env b/.env', 'deleted file mode 100644', 'index 1111111..0000000',
    '--- a/.env', '+++ /dev/null', '@@ -1 +0,0 @@', `-TOKEN=${PASSWORD}`
  ]
  assert.deepEqual(scanDiff(commit('Delete it', ...deleted)), [])
})

test('unchanged lines count only when a secret spans them', () => {
  const near = change('a.md', '@@ -1 +1,2 @@', ` ${GITHUB}`, '+more')
  assert.deepEqual(scanDiff(near.join('\n')), [])
  const spans = change('a.json', '@@ -1,2 +1,2 @@', ' "token":', '-"$TOKEN"', `+"${PASSWORD}"`)
  assert.deepEqual(scanDiff(spans.join('\n')).map((item) => item.line), [2])
  const key = change('a.txt', '@@ -1 +1,2 @@', ` ${PEM()}`, `+${BODY}`)
  noLeak(scanDiff(key.join('\n')), BODY)
})

test('reads added lines that look like diff headers', () => {
  const tricky = change('a.md', '@@ -1 +1,3 @@', '--- a/x', '+++ b/other', '+diff --git a/y b/y', `+${GITHUB}`)
  const findings = scanDiff(tricky.join('\n'))
  assert.deepEqual(findings.map((item) => [item.path, item.line]), [['a.md', 3]])
})

test('checks commit messages, file names, merges and coloured diffs', () => {
  const message = scanDiff(commit(`Use ${GITHUB}`, ...change('a.md', '@@ -0,0 +1 @@', '+x')))
  assert.deepEqual(message.map((item) => [item.path, item.line]), [['(commit details)', 4]])
  noLeak(message, GITHUB)

  const empty = ['diff --git a/x/.env b/x/.env', 'new file mode 100644', 'index 0000000..e69de29']
  assert.deepEqual(scanDiff(commit('Add', ...empty)).map((item) => [item.path, item.rule]), [['x/.env', 'secret-file']])
  const renamed = ['diff --git a/x b/b/server.key', 'similarity index 100%', 'rename from x', 'rename to b/server.key']
  assert.deepEqual(scanDiff(renamed.join('\n')).map((item) => item.path), ['b/server.key'])
  const quoted = change('x', '@@ -0,0 +1 @@', `+${GITHUB}`)
  quoted[3] = '+++ "b/caf\\303\\251.md"'
  assert.deepEqual(scanDiff(quoted.join('\n')).map((item) => item.path), ['café.md'])
  noLeak(scanDiff(change(`${GITHUB}.md`, '@@ -0,0 +1 @@', '+x').join('\n')), GITHUB)

  const merge = ['diff --cc a.md', 'index 1,2..3', '--- a/a.md', '+++ b/a.md', '@@@ -1,1 -1,1 +1,2 @@@', '  same', `++${GITHUB}`]
  assert.deepEqual(scanDiff(merge.join('\n')).map((item) => [item.path, item.line]), [['a.md', 2]])

  const plain = ['--- /dev/null', '+++ b/.env', '@@ -0,0 +1 @@', '+x', '--- a/b.md', '+++ b/b.md', '@@ -0,0 +1 @@', `+${GITHUB}`]
  assert.deepEqual(scanDiff(plain.join('\n')).map((item) => item.path), ['.env', 'b.md'])

  const coloured = change('a.md', '\x1b[36m@@ -0,0 +1 @@\x1b[m', `\x1b[32m+${GITHUB}\x1b[m`)
  noLeak(scanDiff(coloured.join('\n')), GITHUB)
})

test('escaped line breaks do not move a finding off its line', () => {
  for (const gap of ['\\u000a', '\\u000A\\u000d', '\\n', '\\r\\n', '\\u2028', '\\u{a}', '\\x0a', '%0A', '%0d%0a', '\\\\n']) {
    // Only visible once decoded, so the decoded text has to find it.
    const line = `{"x": "${gap.repeat(5)}\\u0067${GITHUB.slice(1)}"}`
    const one = scanDiff(change('a.json', '@@ -0,0 +1 @@', `+${line}`).join('\n'))
    assert.deepEqual(one.map((item) => [item.path, item.line, item.rule]), [['a.json', 1, 'github-token']], gap)
    noLeak(one, GITHUB, GITHUB.slice(1))
    const many = scanDiff(change('a.json', '@@ -4,2 +4,4 @@', ` ${gap}`, `+${gap}`, `+${line}`, ` ${gap}`).join('\n'))
    assert.deepEqual(many.map((item) => item.line), [6], gap)
    assert.deepEqual(scanText('a.json', `${gap}\n${line}\n`).map((item) => item.line), [2], gap)
  }
})

test('refuses files whose changes are missing from the diff', () => {
  const header = change('a.md')
  const cut = [
    header,
    header.slice(0, 3),
    header.slice(0, 2),
    header.slice(0, 1),
    ['--- a/a.md', '+++ b/a.md'],
    [...header, '@@ -1 +1 @@@', '-x', '+y'],
    [...header, '@@@ -1 +1 @@', '-x', '+y'],
    [...header, '@@ -1 +1 @', '-x', '+y'],
    [...header, '@@ -1 +1 @@x', '-x', '+y'],
    [...header, '@@@ -1 -1 +1 @@@@', '--x', '++y'],
    ...['@', '@@', '@@ -9', '@@ -9 +9', '@@ -9 +9 @', '@@ -9 +9 @@@'].flatMap((stray) => [
      [...header, '@@ -1 +1 @@', '-x', '+y', stray],
      [...header, '@@ -1 +1 @@', '-x', '+y', stray, ...change('b.md', '@@ -1 +1 @@', '-x', '+y')]
    ]),
    ['--- a/a.md'],
    [...header, '@@ -1 +1'],
    [...header, ...change('b.md', '@@ -1 +1 @@', '-x', '+y')],
    [...change('b.md', '@@ -1 +1 @@', '-x', '+y'), 'diff --git'],
    ['diff --git a/x b/x', 'new file mode 100644'],
    ['diff --git a/x b/x', 'new file mode 100644', 'index 0000000..1234567'],
    ['diff --git a/x b/x', 'deleted file mode 100644', 'index 1234567..0000000'],
    ['diff --git a/x b/x', 'old mode 100644'],
    ['diff --git a/x b/y', 'similarity index 100%', 'rename from x'],
    ['diff --git a/x b/y', 'similarity index 90%', 'rename from x', 'rename to y'],
    ['diff --git a/x b/y', 'similarity index 90%', 'rename from x', 'rename to y', 'index 1234567..2345678 100644'],
    // The final line break is not an unchanged line.
    change('a.md', '@@ -1 +1,2 @@', '+x')
  ]
  for (const lines of cut) {
    for (const text of [lines.join('\n'), `${lines.join('\n')}\n`, commit('Cut', ...lines)]) {
      const findings = scanDiff(text)
      assert.ok(rules(findings).includes('unscannable'), text)
      noLeak(findings)
    }
  }
})

test('accepts files that have no content changes to show', () => {
  for (const lines of [
    ['diff --git a/x b/x', 'new file mode 100644', 'index 0000000..e69de29'],
    ['diff --git a/x b/x', 'deleted file mode 100644', 'index e69de29..0000000'],
    ['diff --git a/x b/x', 'new file mode 100644', `index ${'0'.repeat(64)}..473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813`],
    ['diff --git a/x b/x', 'old mode 100644', 'new mode 100755'],
    ['diff --git a/x b/y', 'similarity index 100%', 'rename from x', 'rename to y'],
    ['diff --git a/x b/y', 'old mode 100644', 'new mode 100755', 'similarity index 100%', 'copy from x', 'copy to y']
  ]) {
    const next = commit('Next', ...change('a.md', '@@ -1 +1 @@', '-x', '+y'))
    for (const text of [lines.join('\n'), `${commit('One', ...lines)}\n\n${next}\n`]) {
      assert.deepEqual(scanDiff(text), [], text)
    }
  }
})

test('refuses diffs it cannot fully read', () => {
  const binary = ['diff --git a/x.png b/x.png', 'index 1..2 100644', 'Binary files a/x.png and b/x.png differ']
  for (const diff of [
    binary,
    ['diff --git a/x.png b/x.png', 'GIT binary patch', 'literal 0'],
    change('a.md', '@@ -1 +1,9 @@', '+cut short'),
    change('a.md', '@@ -1,2 +1,2 @@', 'no marker', '+x')
  ]) {
    assert.ok(rules(scanDiff(diff.join('\n'))).includes('unscannable'), diff.join('\n'))
  }
  const gone = ['diff --git a/x.png b/x.png', 'deleted file mode 100644', 'Binary files a/x.png and /dev/null differ']
  assert.deepEqual(scanDiff(gone.join('\n')), [])
  assert.deepEqual(scanDiff(''), [])
})

test('stays fast on long and repetitive text', () => {
  const started = Date.now()
  for (const piece of ['a', 'token=', 'https://', 'a:', 'sk-', PEM(), '"password": "', 'curl ', '$(', 'eyJ', ' ', '\\']) {
    scanText('SOUL.md', piece.repeat(Math.ceil(100_000 / piece.length)))
  }
  // Takes well under a second; a pattern that backtracks badly takes many.
  assert.ok(Date.now() - started < 3_000)
})
