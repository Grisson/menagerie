import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { LocalState } from './model.ts'
import {
  findPathCollisions,
  isContainedWithin,
  normalizeAbsolutePath,
  pathsEqual,
  relativePathWithin,
  resolveProjectPath,
  resolveProjectPaths,
  resolveWithinRoot,
  validateRelativeDir
} from './paths.ts'

test('resolves projectsRoot + cloneDir with native OS separators on Linux, macOS, and Windows', () => {
  const linux = resolveWithinRoot('/home/alice/src/', 'games/moon-garden', 'linux')
  assert.ok(linux.ok)
  assert.equal(linux.value, '/home/alice/src/games/moon-garden')

  const darwin = resolveWithinRoot('~/Projects', 'games/moon-garden', 'darwin', '/Users/alice')
  assert.ok(darwin.ok)
  assert.equal(darwin.value, '/Users/alice/Projects/games/moon-garden')

  const winDrive = resolveWithinRoot('c:\\dev\\', 'games/moon-garden', 'win32')
  assert.ok(winDrive.ok)
  assert.equal(winDrive.value, 'C:\\dev\\games\\moon-garden')

  const winRoot = resolveWithinRoot('C:\\', 'teapot', 'win32')
  assert.ok(winRoot.ok)
  assert.equal(winRoot.value, 'C:\\teapot')

  const winTilde = resolveWithinRoot('~/dev', 'teapot', 'win32', 'C:\\Users\\Alice')
  assert.ok(winTilde.ok)
  assert.equal(winTilde.value, 'C:\\Users\\Alice\\dev\\teapot')

  const winUnc = resolveWithinRoot('\\\\fileserver\\work\\repos', 'games/moon-garden', 'win32')
  assert.ok(winUnc.ok)
  assert.equal(winUnc.value, '\\\\fileserver\\work\\repos\\games\\moon-garden')
})

test('prefers LocalState override over projectsRoot + cloneDir', () => {
  const localState: LocalState = {
    schemaVersion: 1,
    lastSyncedCommit: null,
    lastSyncedAt: null,
    projects: [{ slug: 'teapot', orcaRepoId: 'r1', path: 'D:/custom/teapot/' }],
    bots: []
  }

  const winOverride = resolveProjectPath({
    project: { slug: 'teapot', directory: 'teapot' },
    projectsRoot: 'C:\\dev',
    localState,
    platform: 'win32'
  })
  assert.ok(winOverride.ok)
  assert.deepEqual(winOverride.value, {
    slug: 'teapot',
    path: 'D:\\custom\\teapot',
    source: 'override'
  })

  // Optional strict containment mode rejects overrides outside projectsRoot.
  const rejectedOverride = resolveProjectPath({
    project: { slug: 'teapot', directory: 'teapot' },
    projectsRoot: 'C:\\dev',
    localState,
    platform: 'win32',
    requireOverrideContainment: true
  })
  assert.equal(rejectedOverride.ok, false)

  // Non-overridden project falls back to projectsRoot + directory.
  const fallback = resolveProjectPath({
    project: { slug: 'moon-garden', directory: 'games/moon-garden' },
    projectsRoot: 'C:\\dev',
    localState,
    platform: 'win32'
  })
  assert.ok(fallback.ok)
  assert.deepEqual(fallback.value, {
    slug: 'moon-garden',
    path: 'C:\\dev\\games\\moon-garden',
    source: 'projectsRoot'
  })
})

test('rejects traversal, Windows reserved names, trailing dots/spaces, and unsafe paths', () => {
  const badDirs = [
    '',
    '../escape',
    'a/../b',
    './a',
    '/abs/path',
    'a\\b',
    'C:/abs',
    'CON',
    'a/NUL.txt',
    'prn',
    'aux.json',
    'com1',
    'lpt9.log',
    'trailing-dot.',
    'a/trailing-space ',
    '.git/hooks',
    'a/.GIT',
    'GIT~1',
    'cafe\u0301'
  ]

  for (const dir of badDirs) {
    assert.equal(validateRelativeDir(dir).ok, false, `relativeDir should fail: ${dir}`)
    assert.equal(resolveWithinRoot('/home/alice/src', dir, 'linux').ok, false, `linux: ${dir}`)
    assert.equal(resolveWithinRoot('/Users/alice/src', dir, 'darwin').ok, false, `darwin: ${dir}`)
    assert.equal(resolveWithinRoot('C:\\dev', dir, 'win32').ok, false, `win32: ${dir}`)
  }

  // Bad absolute roots / overrides on Windows and POSIX
  for (const badWin of [
    'C:relative',
    '\\root-only',
    '/posix/on/windows',
    '\\\\?\\C:\\dev',
    '\\\\.\\pipe\\foo',
    'C:\\dev\\..\\escape',
    'C:\\dev\\CON\\proj',
    'C:\\dev\\NUL.txt',
    'C:\\dev\\foo.',
    'C:\\dev\\foo '
  ]) {
    assert.equal(normalizeAbsolutePath(badWin, 'win32').ok, false, `win32 abs should fail: ${badWin}`)
  }

  for (const badPosix of ['relative/path', '/home/alice/../etc', 'C:\\dev', '/home/alice\\bob']) {
    assert.equal(normalizeAbsolutePath(badPosix, 'linux').ok, false, `linux abs should fail: ${badPosix}`)
    assert.equal(normalizeAbsolutePath(badPosix, 'darwin').ok, false, `darwin abs should fail: ${badPosix}`)
  }
})

test('enforces strict segment-boundary containment and computes relative paths', () => {
  assert.equal(isContainedWithin('/home/alice/src/teapot', '/home/alice/src', 'linux'), true)
  assert.equal(isContainedWithin('/home/alice/src', '/home/alice/src', 'linux'), false)
  assert.equal(isContainedWithin('/home/alice/src', '/home/alice/src', 'linux', { allowEqual: true }), true)
  // Prefix lookalike must NOT pass!
  assert.equal(isContainedWithin('/home/alice/src-other/teapot', '/home/alice/src', 'linux'), false)
  assert.equal(isContainedWithin('C:\\dev2\\teapot', 'C:\\dev', 'win32'), false)
  assert.equal(isContainedWithin('D:\\dev\\teapot', 'C:\\dev', 'win32'), false)
  assert.equal(isContainedWithin('c:\\DEV\\Games\\Teapot', 'C:\\dev', 'win32'), true)
  assert.equal(isContainedWithin('/Users/Alice/Src/Teapot', '/Users/alice/src', 'darwin'), true)

  assert.equal(
    relativePathWithin('C:\\dev', 'C:\\dev\\games\\moon-garden', 'win32'),
    'games/moon-garden'
  )
  assert.equal(relativePathWithin('/home/alice/src', '/home/alice/other/teapot', 'linux'), null)

  assert.equal(pathsEqual('C:/dev/Teapot/', 'c:\\DEV\\teapot', 'win32'), true)
  assert.equal(pathsEqual('/Users/Alice/Teapot', '/Users/alice/teapot', 'darwin'), true)
  assert.equal(pathsEqual('/home/alice/Teapot', '/home/alice/teapot', 'linux'), false)
})

test('detects case-folded duplicate and nested path collisions across all platforms', () => {
  for (const [platform, root] of [
    ['linux', '/home/alice/src'],
    ['darwin', '/Users/alice/src'],
    ['win32', 'C:\\dev']
  ] as const) {
    const dupResult = resolveProjectPaths({
      projects: [
        { slug: 'teapot-a', directory: 'Teapot' },
        { slug: 'teapot-b', directory: 'teapot' }
      ],
      projectsRoot: root,
      localState: null,
      platform
    })
    assert.equal(dupResult.ok, false, `duplicate case-folded collision on ${platform}`)
    assert.ok(dupResult.issues.some((i) => /collides/.test(i.message)))

    const nestedResult = resolveProjectPaths({
      projects: [
        { slug: 'parent', directory: 'Teapot' },
        { slug: 'child', directory: 'teapot/sub' }
      ],
      projectsRoot: root,
      localState: null,
      platform
    })
    assert.equal(nestedResult.ok, false, `nested case-folded collision on ${platform}`)
    assert.ok(nestedResult.issues.some((i) => /nested/.test(i.message)))
  }

  const collisions = findPathCollisions(
    [
      { key: 'a', path: '/home/alice/src/Teapot' },
      { key: 'b', path: '/home/alice/src/teapot' },
      { key: 'c', path: '/home/alice/src/other' }
    ],
    'linux'
  )
  assert.equal(collisions.length, 1)
  assert.equal(collisions[0]!.reason, 'duplicate')
  assert.equal(collisions[0]!.key, 'b')
  assert.equal(collisions[0]!.collidesWith, 'a')
})
