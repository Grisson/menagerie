import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MenagerieError } from './model.ts'
import type { LocalState } from './model.ts'
import {
  checkBackupFolderCollision,
  findPathCollisions,
  isContainedWithin,
  normalizeAbsolutePath,
  pathsEqual,
  relativePathWithin,
  resolvePrivateRepoPath,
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

test('restore without a clone folder uses a unique registered remote and rejects ambiguity', () => {
  const project = { slug: 'teapot', directory: 'teapot', repoUrl: 'https://github.com/acme/teapot.git' }
  const repo = { id: 'r1', name: 'Teapot', kind: 'git' as const, path: '/work/tea',
    remoteUrl: 'git@github.com:acme/teapot.git' }
  const input = { project, projectsRoot: null, platform: 'linux' as const, localState: null }
  const result = resolveProjectPath({ ...input, orcaRepos: [repo] })
  assert.ok(result.ok)
  assert.equal(result.value.path, repo.path)
  const ambiguous = resolveProjectPath({ ...input, orcaRepos: [repo, { ...repo, id: 'r2', path: '/other' }] })
  assert.ok(!ambiguous.ok)
  assert.match(ambiguous.issues[0].message, /multiple/i)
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

test('resolvePrivateRepoPath derives safe backup folder paths for HTTPS, SSH, .git, POSIX, and Windows', () => {
  assert.equal(
    resolvePrivateRepoPath('/home/alice/Backups/', 'https://github.com/alice/orca-backup.git', 'linux'),
    '/home/alice/Backups/orca-backup'
  )
  assert.equal(
    resolvePrivateRepoPath('/Users/alice/Backups', 'git@github.com:alice/my-bots.git', 'darwin'),
    '/Users/alice/Backups/my-bots'
  )
  assert.equal(
    resolvePrivateRepoPath('/home/alice/Backups', 'ssh://git@gitlab.example.com:2222/team/menagerie-backup/', 'linux'),
    '/home/alice/Backups/menagerie-backup'
  )
  assert.equal(
    resolvePrivateRepoPath('C:\\Users\\Alice\\Backups\\', 'https://github.com/alice/orca-backup.git', 'win32'),
    'C:\\Users\\Alice\\Backups\\orca-backup'
  )
  // Infers Windows vs POSIX platform when platform argument is omitted.
  assert.equal(
    resolvePrivateRepoPath('C:/Users/Alice/Backups/', 'git@github.com:alice/orca-backup'),
    'C:\\Users\\Alice\\Backups\\orca-backup'
  )
  assert.equal(
    resolvePrivateRepoPath('/home/alice/Backups', 'https://github.com/alice/orca-backup'),
    '/home/alice/Backups/orca-backup'
  )
  // Expands ~ when homeDir is provided.
  assert.equal(
    resolvePrivateRepoPath('~/Backups', 'https://github.com/alice/orca-backup.git', 'darwin', '/Users/alice'),
    '/Users/alice/Backups/orca-backup'
  )

  // Rejects reserved Windows names, traversal, invalid URLs, credentials, and bad parent dirs.
  for (const [parent, url, platform] of [
    ['/home/alice/Backups', 'https://github.com/alice/con.git', 'linux'],
    ['/home/alice/Backups', 'https://github.com/alice/NUL', 'linux'],
    ['C:\\Backups', 'https://github.com/alice/com1.git', 'win32'],
    ['/home/alice/Backups', 'https://github.com/alice/..', 'linux'],
    ['/home/alice/Backups', 'https://github.com/alice/repo..git', 'linux'],
    ['/home/alice/Backups', 'https://token:secret@github.com/alice/repo.git', 'linux'],
    ['/home/alice/Backups', 'not-a-url', 'linux'],
    ['relative/backups', 'https://github.com/alice/orca-backup.git', 'linux'],
    ['/home/alice/../etc', 'https://github.com/alice/orca-backup.git', 'linux']
  ] as const) {
    assert.throws(
      () => resolvePrivateRepoPath(parent, url, platform),
      (err: unknown) => err instanceof MenagerieError && err.code === 'invalid_input',
      `expected invalid_input for (${parent}, ${url})`
    )
  }
})

test('checkBackupFolderCollision allows sibling repo under projectsRoot but blocks overlaps with projectsRoot, projects, and appDataDir', () => {
  // Sibling repo inside projectsRoot (no project checkout at that path) IS allowed.
  assert.deepEqual(
    checkBackupFolderCollision({
      targetPath: '/home/u/code/orca-backup',
      projectsRoot: '/home/u/code',
      projectPaths: ['/home/u/code/teapot', '/home/u/code/orca'],
      appDataDir: '/home/u/.config/orca/plugins/menagerie',
      platform: 'linux'
    }),
    { ok: true }
  )

  // Exact match on projectsRoot is blocked (even with trailing slash).
  const eqRoot = checkBackupFolderCollision({
    targetPath: '/home/u/code/',
    projectsRoot: '/home/u/code',
    projectPaths: [],
    appDataDir: '/home/u/.config/orca/plugins/menagerie',
    platform: 'linux'
  })
  assert.equal(eqRoot.ok, false)
  if (!eqRoot.ok) assert.match(eqRoot.reason, /Projects folder/)

  // Ancestor of projectsRoot is blocked.
  const ancestorRoot = checkBackupFolderCollision({
    targetPath: '/home/u',
    projectsRoot: '/home/u/code',
    projectPaths: [],
    appDataDir: null,
    platform: 'linux'
  })
  assert.equal(ancestorRoot.ok, false)

  // Exact, descendant, and ancestor of known project checkouts are blocked.
  for (const targetPath of [
    '/home/u/code/teapot',
    '/home/u/code/teapot/nested-backup',
    '/home/u/code/games'
  ]) {
    const res = checkBackupFolderCollision({
      targetPath,
      projectsRoot: '/home/u/other-root',
      projectPaths: ['/home/u/code/teapot', '/home/u/code/games/moon-garden'],
      appDataDir: '/home/u/.menagerie',
      platform: 'linux'
    })
    assert.equal(res.ok, false, `expected collision for ${targetPath}`)
  }

  // Exact, inside, and containing appDataDir are blocked.
  for (const targetPath of [
    '/home/u/.config/orca/plugins/menagerie',
    '/home/u/.config/orca/plugins/menagerie/backup',
    '/home/u/.config/orca/plugins'
  ]) {
    const res = checkBackupFolderCollision({
      targetPath,
      projectsRoot: '/home/u/code',
      projectPaths: [],
      appDataDir: '/home/u/.config/orca/plugins/menagerie',
      platform: 'linux'
    })
    assert.equal(res.ok, false, `expected appDataDir collision for ${targetPath}`)
    if (!res.ok) assert.match(res.reason, /data folder/)
  }

  // Case-insensitive comparisons and separator normalization on Windows and macOS.
  const winCollision = checkBackupFolderCollision({
    targetPath: 'c:/Users/Alice/Code/Teapot/',
    projectsRoot: 'C:\\Users\\Alice\\Code',
    projectPaths: ['C:\\Users\\Alice\\Code\\teapot'],
    appDataDir: 'C:\\Users\\Alice\\AppData\\Roaming\\Orca\\menagerie',
    platform: 'win32'
  })
  assert.equal(winCollision.ok, false)

  const winSiblingAllowed = checkBackupFolderCollision({
    targetPath: 'c:/Users/Alice/Code/Orca-Backup/',
    projectsRoot: 'C:\\Users\\Alice\\Code',
    projectPaths: ['C:\\Users\\Alice\\Code\\Orca'],
    appDataDir: 'C:\\Users\\Alice\\AppData\\Roaming\\Orca\\menagerie',
    platform: 'win32'
  })
  assert.deepEqual(winSiblingAllowed, { ok: true })

  const macCollision = checkBackupFolderCollision({
    targetPath: '/Users/Alice/Code/TEAPOT/Sub',
    projectsRoot: '/Users/alice/code',
    projectPaths: ['/Users/alice/code/teapot'],
    appDataDir: '/Users/alice/Library/Application Support/Orca/menagerie',
    platform: 'darwin'
  })
  assert.equal(macCollision.ok, false)

  // Linux remains case-sensitive for distinct sibling folders.
  const linuxDifferentCase = checkBackupFolderCollision({
    targetPath: '/home/alice/code/Teapot',
    projectsRoot: '/home/alice/code',
    projectPaths: ['/home/alice/code/teapot'],
    appDataDir: '/home/alice/.menagerie',
    platform: 'linux'
  })
  assert.deepEqual(linuxDifferentCase, { ok: true })
})
