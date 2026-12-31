import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  canonicalRemoteKey,
  githubPullRequestUrl,
  parseRemote,
  remotesEqual
} from './remotes.ts'

test('normalizes HTTPS, SSH, and SCP remote URLs to identical canonical keys', () => {
  const equivalents = [
    'https://github.com/Owner/Repo.git',
    'https://github.com/owner/repo',
    'https://GITHUB.COM/Owner/Repo/',
    'https://github.com:443/Owner/Repo.GIT',
    'git@github.com:owner/repo',
    'git@github.com:Owner/Repo.git',
    'git@github.com:/Owner/Repo.git',
    'ssh://git@github.com/Owner/Repo.git',
    'ssh://git@github.com:22/owner/repo/',
    'ssh://github.com/owner/repo'
  ]

  for (const url of equivalents) {
    assert.equal(canonicalRemoteKey(url), 'github.com/owner/repo', url)
  }

  for (const a of equivalents) {
    for (const b of equivalents) {
      assert.equal(remotesEqual(a, b), true, `${a} === ${b}`)
    }
  }
})

test('distinguishes different hosts, non-default ports, and repositories', () => {
  assert.equal(
    remotesEqual('https://github.com/owner/repo.git', 'https://gitlab.com/owner/repo.git'),
    false
  )
  assert.equal(
    remotesEqual('https://github.com/owner/repo-a.git', 'https://github.com/owner/repo-b.git'),
    false
  )
  assert.equal(
    canonicalRemoteKey('https://git.example.com:8443/acme/teapot.git'),
    'git.example.com:8443/acme/teapot'
  )
  assert.equal(
    remotesEqual(
      'https://git.example.com:8443/acme/teapot.git',
      'https://git.example.com/acme/teapot.git'
    ),
    false
  )
  assert.equal(
    remotesEqual(
      'ssh://git@git.example.com:2222/acme/teapot.git',
      'ssh://git@git.example.com:2222/ACME/Teapot'
    ),
    true
  )
})

test('parses protocol, host, port, user, and case-preserved segments', () => {
  const httpsParsed = parseRemote('https://GitHub.com/Grisson/Menagerie.git')
  assert.ok(httpsParsed.ok)
  assert.deepEqual(httpsParsed.value, {
    protocol: 'https',
    host: 'github.com',
    port: null,
    user: null,
    path: 'Grisson/Menagerie',
    segments: ['Grisson', 'Menagerie'],
    canonicalKey: 'github.com/grisson/menagerie'
  })

  const scpParsed = parseRemote('git@git.example.com:Acme/Nested/Teapot.git')
  assert.ok(scpParsed.ok)
  assert.deepEqual(scpParsed.value, {
    protocol: 'ssh',
    host: 'git.example.com',
    port: null,
    user: 'git',
    path: 'Acme/Nested/Teapot',
    segments: ['Acme', 'Nested', 'Teapot'],
    canonicalKey: 'git.example.com/acme/nested/teapot'
  })
})

test('rejects credential-bearing, malformed, and unsafe remote URLs', () => {
  const rejected = [
    '',
    'http://github.com/owner/repo.git',
    'https://user:hunter2@github.com/owner/repo.git',
    'https://ghp_1234567890abcdefghij1234567890@github.com/owner/repo.git',
    'https://token@github.com/owner/repo.git',
    'https://github.com/owner/repo.git?token=supersecretvalue',
    'https://github.com/owner/repo.git#frag',
    'ssh://user:hunter2@github.com/owner/repo.git',
    `ssh://ghp_${'a'.repeat(36)}@github.com/owner/repo.git`,
    'user:hunter2@github.com:owner/repo.git',
    'https://github.com:0/owner/repo.git',
    'https://github.com:70000/owner/repo.git',
    'https://github.com/owner/../repo.git',
    'https://github.com/.git',
    'https://github.com/owner/.git',
    'file:///srv/repo.git',
    'ext::sh -c id',
    '--upload-pack=evil'
  ]

  for (const url of rejected) {
    const parsed = parseRemote(url)
    assert.equal(parsed.ok, false, `expected rejection for ${url}`)
    assert.equal(canonicalRemoteKey(url), null, url)
    assert.equal(remotesEqual(url, url), false, `invalid URL must never equal itself: ${url}`)
    // Error messages must never echo rejected credentials.
    assert.ok(!JSON.stringify(parsed).includes('hunter2'), url)
    assert.ok(!JSON.stringify(parsed).includes('supersecretvalue'), url)
  }
})

test('derives GitHub PR creation URLs and returns null for non-GitHub hosts or invalid branches', () => {
  assert.equal(
    githubPullRequestUrl('https://github.com/Grisson/menagerie.git', 'menagerie/otto-a1b2c3'),
    'https://github.com/Grisson/menagerie/pull/new/menagerie/otto-a1b2c3'
  )
  assert.equal(
    githubPullRequestUrl('git@github.com:Owner/Repo.git', 'menagerie/fern-12345678'),
    'https://github.com/Owner/Repo/pull/new/menagerie/fern-12345678'
  )
  assert.equal(
    githubPullRequestUrl('ssh://git@github.com:22/owner/repo', 'feature/test'),
    'https://github.com/owner/repo/pull/new/feature/test'
  )

  // Non-GitHub hosts, lookalike hosts, non-standard ports, nested paths, invalid URLs/branches
  for (const [url, branch] of [
    ['https://gitlab.com/owner/repo.git', 'menagerie/otto-a1b2c3'],
    ['https://git.example.com/acme/teapot.git', 'menagerie/otto-a1b2c3'],
    ['https://github.com.evil.example/owner/repo.git', 'menagerie/otto-a1b2c3'],
    ['https://github.com:8443/owner/repo.git', 'menagerie/otto-a1b2c3'],
    ['https://github.com/owner/sub/repo.git', 'menagerie/otto-a1b2c3'],
    ['https://user:pass@github.com/owner/repo.git', 'menagerie/otto-a1b2c3'],
    ['https://github.com/owner/repo.git', 'HEAD'],
    ['https://github.com/owner/repo.git', '-bad-branch'],
    ['https://github.com/owner/repo.git', 'bad..branch'],
    ['https://github.com/owner/repo.git', '']
  ] as [string, string][]) {
    assert.equal(githubPullRequestUrl(url, branch), null, `${url} @ ${branch}`)
  }
})
