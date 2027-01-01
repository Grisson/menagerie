import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PortableFile } from './model.ts'
import {
  factsToForget,
  isInitialBotSoul,
  isStarterMemory,
  mergeMemoryIndex,
  mergePortableFiles,
  mergeTextFile
} from './merge.ts'

function portable(path: string, content: string, overrides: Partial<PortableFile> = {}): PortableFile {
  return { path, encoding: 'utf8', content, executable: false, ...overrides }
}

test('MEMORY.md 3-way merge keeps independent local and remote additions in deterministic order', () => {
  const base = '- [Cactus](memory/cactus.md): needs little water\n'
  const local = `${base}- Prefers morning reminders\n`
  const remote = `${base}- Likes ceramic pots\n`

  const res = mergeMemoryIndex({ base, local, remote })
  assert.equal(
    res.merged,
    '- [Cactus](memory/cactus.md): needs little water\n- Likes ceramic pots\n- Prefers morning reminders\n'
  )
  assert.deepEqual(res.forgetFacts, [])
  assert.deepEqual(res.localAdded, ['- Prefers morning reminders'])
  assert.deepEqual(res.remoteAdded, ['- Likes ceramic pots'])
  assert.deepEqual(res.localDeleted, [])
  assert.equal(res.localChanged, true)
  assert.equal(res.remoteChanged, true)

  // Deterministic across repeated runs and CRLF line endings on Windows.
  const winRes = mergeMemoryIndex({
    base: base.replace(/\n/g, '\r\n'),
    local: local.replace(/\n/g, '\r\n'),
    remote
  })
  assert.deepEqual(winRes, res)
})

test('MEMORY.md 3-way merge emits explicit forgetFacts when lines in base are deleted on remote', () => {
  const base = '- Fact one\n- Fact two (obsolete)\n- Fact three\n'
  const local = '- Fact one\n- Fact two (obsolete)\n- Fact three\n- Local addition\n'
  const remote = '- Fact one\n- Fact three\n- Remote addition\n'

  const res = mergeMemoryIndex({ base, local, remote })
  assert.deepEqual(res.forgetFacts, ['- Fact two (obsolete)'])
  assert.equal(
    res.merged,
    '- Fact one\n- Fact three\n- Remote addition\n- Local addition\n'
  )
  assert.equal(res.localChanged, true)
  assert.equal(res.remoteChanged, true)

  // If the fact was already deleted on both local and remote, forgetFacts is empty (idempotent).
  const bothDeleted = mergeMemoryIndex({
    base,
    local: '- Fact one\n- Fact three\n',
    remote: '- Fact one\n- Fact three\n'
  })
  assert.deepEqual(bothDeleted.forgetFacts, [])
  assert.equal(bothDeleted.localChanged, false)
  assert.equal(bothDeleted.remoteChanged, false)
})

test('MEMORY.md merge with base === null NEVER infers deletions and takes the union', () => {
  const local = '- Shared fact\n- Local-only fact\n'
  const remote = '- Shared fact\n- Remote-only fact\n'

  const res = mergeMemoryIndex({ base: null, local, remote })
  assert.deepEqual(res.forgetFacts, [])
  assert.deepEqual(res.localDeleted, [])
  assert.equal(res.merged, '- Shared fact\n- Remote-only fact\n- Local-only fact\n')
  assert.deepEqual(res.localAdded, ['- Local-only fact'])
  assert.deepEqual(res.remoteAdded, ['- Remote-only fact'])

  // Even when remote is null (empty on remote), local facts survive untouched!
  const remoteNull = mergeMemoryIndex({ base: null, local, remote: null })
  assert.deepEqual(remoteNull.forgetFacts, [])
  assert.equal(remoteNull.merged, local)
  assert.equal(remoteNull.localChanged, false)
  assert.equal(remoteNull.remoteChanged, true)
})

test('MEMORY.md merge respects local deletions when base is present', () => {
  const base = '- Keep me\n- Deleted locally\n'
  const local = '- Keep me\n'
  const remote = '- Keep me\n- Deleted locally\n- Added remotely\n'

  const res = mergeMemoryIndex({ base, local, remote })
  assert.deepEqual(res.forgetFacts, [])
  assert.deepEqual(res.localDeleted, ['- Deleted locally'])
  assert.equal(res.merged, '- Keep me\n- Added remotely\n')
})

test('text file 3-way merge fast-forwards single-sided edits and reports explicit conflicts on divergence', () => {
  const base = 'Waters the imaginary plants.\n'

  // Only remote changed -> clean fast-forward remote
  const ffRemote = mergeTextFile({
    path: 'SOUL.md',
    base,
    local: base,
    remote: 'Waters all imaginary plants daily.\n'
  })
  assert.equal(ffRemote.status, 'fast_forward_remote')
  assert.equal(ffRemote.merged, 'Waters all imaginary plants daily.\n')
  assert.equal(ffRemote.conflict, null)
  assert.equal(ffRemote.localChanged, true)
  assert.equal(ffRemote.remoteChanged, false)

  // Only local changed -> clean fast-forward local
  const ffLocal = mergeTextFile({
    path: 'SOUL.md',
    base,
    local: 'Waters desert plants.\n',
    remote: base
  })
  assert.equal(ffLocal.status, 'fast_forward_local')
  assert.equal(ffLocal.merged, 'Waters desert plants.\n')
  assert.equal(ffLocal.conflict, null)
  assert.equal(ffLocal.localChanged, false)
  assert.equal(ffLocal.remoteChanged, true)

  // Both changed differently -> explicit conflict preserving base, local, and remote
  const conflict = mergeTextFile({
    path: 'SOUL.md',
    base,
    local: 'Local SOUL version.\n',
    remote: 'Remote SOUL version.\n'
  })
  assert.equal(conflict.status, 'conflict')
  assert.equal(conflict.merged, null)
  assert.deepEqual(conflict.conflict, {
    path: 'SOUL.md',
    reason: 'both_modified',
    base,
    local: 'Local SOUL version.\n',
    remote: 'Remote SOUL version.\n'
  })

  // Missing base with differing local and remote -> both_added conflict preserving both sides
  const bothAdded = mergeTextFile({
    path: 'SOUL.md',
    base: null,
    local: 'Local initial SOUL.\n',
    remote: 'Remote initial SOUL.\n'
  })
  assert.equal(bothAdded.status, 'conflict')
  assert.equal(bothAdded.conflict?.reason, 'both_added')
  assert.equal(bothAdded.conflict?.local, 'Local initial SOUL.\n')
  assert.equal(bothAdded.conflict?.remote, 'Remote initial SOUL.\n')

  // Identical edits on both sides (even with CRLF vs LF) -> unchanged
  const converged = mergeTextFile({
    path: 'SOUL.md',
    base,
    local: 'Same edit.\r\n',
    remote: 'Same edit.\n'
  })
  assert.equal(converged.status, 'unchanged')
  assert.equal(converged.merged, 'Same edit.\n')
  assert.equal(converged.conflict, null)
})

test('portable file set 3-way merge handles skills and memory trees cleanly and detects conflicts', () => {
  const base = [
    portable('skills/a/SKILL.md', 'v1\n'),
    portable('skills/b/SKILL.md', 'v1\n'),
    portable('skills/deleted-remote/SKILL.md', 'old\n')
  ]
  const local = [
    portable('skills/a/SKILL.md', 'v1\n'),
    portable('skills/b/SKILL.md', 'local-v2\n'),
    portable('skills/deleted-remote/SKILL.md', 'old\n'),
    portable('skills/local-new/SKILL.md', 'new-local\n')
  ]
  const remote = [
    portable('skills/a/SKILL.md', 'remote-v2\n'),
    portable('skills/b/SKILL.md', 'remote-v2\n'),
    portable('skills/remote-new/SKILL.md', 'new-remote\n')
  ]

  const res = mergePortableFiles({ base, local, remote })
  assert.equal(res.conflicts.length, 1)
  assert.equal(res.conflicts[0]!.path, 'skills/b/SKILL.md')
  assert.equal(res.conflicts[0]!.reason, 'both_modified')
  assert.equal(res.conflicts[0]!.local?.content, 'local-v2\n')
  assert.equal(res.conflicts[0]!.remote?.content, 'remote-v2\n')

  assert.deepEqual(
    res.files.map((f) => [f.path, f.content]),
    [
      ['skills/a/SKILL.md', 'remote-v2\n'],
      ['skills/local-new/SKILL.md', 'new-local\n'],
      ['skills/remote-new/SKILL.md', 'new-remote\n']
    ]
  )
  assert.deepEqual(res.localChangedPaths, [
    'skills/a/SKILL.md',
    'skills/deleted-remote/SKILL.md',
    'skills/remote-new/SKILL.md'
  ])
  assert.deepEqual(res.remoteChangedPaths, ['skills/local-new/SKILL.md'])
})

test('text and portable merges handle modify/delete conflicts and base64 files', () => {
  const modDel = mergeTextFile({
    path: 'memory/cactus.md',
    base: 'old\n',
    local: 'edited locally\n',
    remote: null
  })
  assert.equal(modDel.status, 'conflict')
  assert.equal(modDel.conflict?.reason, 'modify_delete')
  assert.equal(modDel.conflict?.local, 'edited locally\n')
  assert.equal(modDel.conflict?.remote, null)

  const binConflict = mergePortableFiles({
    base: [portable('skills/icon.bin', 'AAAA', { encoding: 'base64' })],
    local: [portable('skills/icon.bin', 'AAAB', { encoding: 'base64' })],
    remote: [portable('skills/icon.bin', 'AAAC', { encoding: 'base64' })]
  })
  assert.equal(binConflict.conflicts.length, 1)
  assert.equal(binConflict.conflicts[0]!.reason, 'both_modified')
  assert.equal(binConflict.conflicts[0]!.local?.content, 'AAAB')
  assert.equal(binConflict.conflicts[0]!.remote?.content, 'AAAC')
})

test('B1: mergePortableFiles does not infer deletions when remote or local collection is null', () => {
  const skill = portable('skills/watering/SKILL.md', 'Water plants.\n')

  const missingRemote = mergePortableFiles({
    base: [skill],
    local: [skill],
    remote: null
  })
  assert.equal(missingRemote.conflicts.length, 0)
  assert.deepEqual(missingRemote.files, [skill])
  assert.deepEqual(missingRemote.remoteChangedPaths, ['skills/watering/SKILL.md'])

  const missingLocal = mergePortableFiles({
    base: [skill],
    local: null,
    remote: [skill]
  })
  assert.equal(missingLocal.conflicts.length, 0)
  assert.deepEqual(missingLocal.files, [skill])
  assert.deepEqual(missingLocal.localChangedPaths, ['skills/watering/SKILL.md'])
})

test('B3: isInitialBotSoul recognizes empty, placeholder, and purpose-only SOUL.md but not real edits', () => {
  const bot = { name: 'Fern', purpose: 'Waters the imaginary plants.' }

  for (const initial of [
    '',
    '   \n\t\n',
    '# Fern\n',
    '# Fern\n\nDescribe Fern here.\n',
    '# Fern\n\nDescribe how this bot behaves here.',
    '# SOUL\n\n<!-- Describe what this bot does here -->\n',
    'Waters the imaginary plants.\n',
    '# Fern\n\nWaters the imaginary plants.\n'
  ]) {
    assert.equal(isInitialBotSoul(initial, bot), true, `expected initial: ${JSON.stringify(initial)}`)
  }

  for (const edited of [
    'Local edited SOUL.\n',
    '# Fern\n\nAlways water succulents last.\n',
    'Waters the imaginary plants.\n\nCustom extra instruction.\n',
    '# Custom Title\n\nDescribe Fern here.\n'
  ]) {
    assert.equal(isInitialBotSoul(edited, bot), false, `expected edited: ${JSON.stringify(edited)}`)
  }
})

test('v0.6.0: isInitialBotSoul accepts only the exact starter Orca 1.4.329 writes for this bot', () => {
  const bot = { name: 'Fern (v1.0)', purpose: 'Waters the imaginary plants.' }
  const starter = (heading: string, name = heading) =>
    `# ${heading}\n\nDescribe ${name} here: what it is for, how it talks, and what it must never do.\n`
  const exact = starter(bot.name)
  for (const soul of [exact, exact.replaceAll('\n', '\r\n')]) {
    assert.equal(isInitialBotSoul(soul, bot), true, JSON.stringify(soul))
  }
  for (const soul of [
    starter('Otto'),
    starter(bot.name, 'Otto'),
    starter('Otto', bot.name),
    starter('Fern (v1x0)'),
    exact + 'Always water succulents last.\n',
    exact.replace('do.\n', 'do. Water at dawn.\n'),
    exact.replace('do.\n', 'do!\n'),
    exact.replace('here:', 'here;'),
    exact.replace('how it talks', 'how it sings'),
    exact.split('\n').slice(2).join('\n')
  ]) {
    assert.equal(isInitialBotSoul(soul, bot), false, JSON.stringify(soul))
  }
})

test('v0.6.0: isStarterMemory accepts only the exact MEMORY.md Orca writes', () => {
  const starter = '# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n'
  assert.equal(isStarterMemory(starter), true)
  assert.equal(isStarterMemory(starter.replaceAll('\n', '\r\n')), true)
  for (const index of [null, '', '# Memory\n', starter + '- A fact\n', starter.replace('newest', 'oldest')]) {
    assert.equal(isStarterMemory(index), false, JSON.stringify(index))
  }
})

test('v0.6.0: factsToForget skips lines that are not facts and facts the merged file still states', () => {
  const merged = '# Memory\n\n- 2026-05-01 The cactus likes sun\n- Water the orchid weekly\n'
  assert.deepEqual(
    factsToForget(
      [
        '# Memory',
        '## Plants',
        'One line per fact, newest first. Longer notes go in memory/<topic>.md.',
        '---',
        '| a | b |',
        '<!-- note -->',
        // Orca would match these to the restored cactus line and delete it.
        '- The cactus likes sun',
        '- 2026-04-02: The cactus  likes sun \u00B7 from: Otto',
        // The CLI refuses these as options.
        '- --all',
        '-5 degrees is too cold',
        '- Water the orchid',
        'A plain fact'
      ],
      merged
    ),
    ['- Water the orchid', 'A plain fact']
  )
  assert.deepEqual(factsToForget(['- Water the orchid'], null), [])
})

test('B8: mergePortableFiles reports intra-side case-colliding files as conflicts instead of dropping one', () => {
  const localCollision = mergePortableFiles({
    base: null,
    local: [portable('memory/Foo.md', 'upper\n'), portable('memory/foo.md', 'lower\n')],
    remote: []
  })
  assert.equal(localCollision.files.length, 0)
  assert.equal(localCollision.conflicts.length, 1)
  assert.equal(localCollision.conflicts[0]!.reason, 'case_collision')
  assert.deepEqual(localCollision.conflicts[0]!.collidingPaths, ['memory/Foo.md', 'memory/foo.md'])

  const remoteCollision = mergePortableFiles({
    base: null,
    local: [],
    remote: [portable('skills/A/SKILL.md', 'one\n'), portable('skills/a/SKILL.md', 'two\n')]
  })
  assert.equal(remoteCollision.files.length, 0)
  assert.equal(remoteCollision.conflicts.length, 1)
  assert.equal(remoteCollision.conflicts[0]!.reason, 'case_collision')
  assert.deepEqual(remoteCollision.conflicts[0]!.collidingPaths, [
    'skills/A/SKILL.md',
    'skills/a/SKILL.md'
  ])
})
