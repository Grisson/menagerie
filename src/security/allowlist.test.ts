import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { test } from 'node:test'
import { checkPath, classifyFiles, secretFileReason } from './allowlist.ts'
import type { AllowlistTarget, DiscoveredFile } from './allowlist.ts'

const PRIVATE: AllowlistTarget = { kind: 'private-repo' }
const WORKSPACE: AllowlistTarget = { kind: 'workspace-blueprint', botSlug: 'otto' }
const FOLDER: AllowlistTarget = { kind: 'bot-folder' }
const OTTO = '.menagerie/bots/otto'

const verdict = (path: string, target: AllowlistTarget) => checkPath(path, target).verdict

function fixtureFiles(folder: string): DiscoveredFile[] {
  const root = new URL(`../../test/fixtures/${folder}/`, import.meta.url)
  const walk = (prefix: string): DiscoveredFile[] =>
    readdirSync(new URL(prefix, root), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(`${prefix}${entry.name}/`)
        : [{ path: `${prefix}${entry.name}`, type: 'file' as const }]
    )
  return walk('')
}

test('allows every file of the example repositories', () => {
  for (const [folder, target] of [
    ['private-repo', PRIVATE],
    ['workspace-repo', WORKSPACE]
  ] as const) {
    const files = fixtureFiles(folder)
    assert.ok(files.length > 0)
    assert.deepEqual(classifyFiles(files, target), {
      allowed: files.map((file) => file.path),
      ignored: [],
      rejected: []
    })
  }
})

test('refuses secrets, agent files and unsafe paths for every target', () => {
  const names = [
    '.env', '.env.local', '.ENV', 'server.key', 'cert.PEM', 'vault.enc', 'state.sqlite',
    'state.sqlite3-wal', 'x.db', 'x.db-journal', 'Cookies', 'Cookies-journal', 'AGENTS.md',
    'claude.md', '.claude/settings.json', '.agents/x.md', 'id_ed25519', '.netrc', '.orca/x',
    '.env/x', 'CLAUDE\u200b.md', 'a\\.env', '../x', './x', 'a//b', '.git/config'
  ]
  for (const [prefix, target] of [
    ['bots/fern/blueprint/skills/a/', PRIVATE],
    ['bots/fern/memory/', PRIVATE],
    ['', PRIVATE],
    [`${OTTO}/skills/a/`, WORKSPACE],
    ['', WORKSPACE],
    ['skills/a/', FOLDER],
    ['memory/', FOLDER]
  ] as const) {
    for (const name of names) assert.equal(verdict(prefix + name, target), 'rejected', prefix + name)
  }
  for (const target of [PRIVATE, WORKSPACE, FOLDER]) {
    for (const path of [
      '', '/etc/passwd', '/SOUL.md', 'C:\\bots\\SOUL.md', 'C:/SOUL.md', '\\\\server\\share\\SOUL.md',
      '//server/share/SOUL.md', '~/.orca/bots/fern/bot.json', '~/SOUL.md'
    ]) {
      assert.equal(verdict(path, target), 'rejected', path)
    }
  }
})

test("refuses Orca's internal bot.json but allows Menagerie's", () => {
  assert.equal(verdict('bots/fern/blueprint/bot.json', PRIVATE), 'allowed')
  assert.equal(verdict(`${OTTO}/bot.json`, WORKSPACE), 'allowed')
  assert.equal(verdict('bots/fern/bot.json', PRIVATE), 'rejected')
  assert.equal(verdict('bot.json', FOLDER), 'rejected')
  assert.equal(verdict('Bot.json', FOLDER), 'rejected')
})

test('never lets memory into a workspace blueprint', () => {
  for (const path of [
    'MEMORY.md', 'memory.md', 'Memory.MD', 'memory/x.md', `${OTTO}/MEMORY.md`, `${OTTO}/memory/x.md`,
    `${OTTO}/skills/MEMORY.md`, `${OTTO}/skills/a/Memory/x.md`, `${OTTO}/skills/memory/SKILL.md`,
    `${OTTO}/skills/a/MEMORY.md.bak`, `${OTTO}/skills/a/MEM\u200bORY.md`,
    `${OTTO}/skills/a/ＭＥＭＯＲＹ.md`, `${OTTO}\\memory\\x.md`, 'bots/fern/MEMORY.md', '/x/MEMORY.md'
  ]) {
    const result = checkPath(path, WORKSPACE)
    assert.ok(result.verdict === 'rejected' && /memory is private/.test(result.reason), path)
  }
  assert.equal(verdict(`${OTTO}/skills/memory-palace/SKILL.md`, WORKSPACE), 'allowed')
  assert.equal(verdict('bots/fern/blueprint/skills/memory/SKILL.md', PRIVATE), 'rejected')
  assert.equal(verdict('skills/a/MEMORY.md', FOLDER), 'rejected')
  assert.equal(verdict('bots/fern/MEMORY.md', PRIVATE), 'allowed')
  assert.equal(verdict('MEMORY.md', FOLDER), 'allowed')
})

test('ignores files that are not on the list', () => {
  for (const path of [
    'README.md', 'bots/fern/notes.md', 'bots/fern/blueprint/notes.md', 'bots/Fern/binding.json',
    'projects/a/b.json', 'projects/Bad.json', 'bots/fern/blueprint/soul.md', 'SOUL.md'
  ]) {
    assert.equal(verdict(path, PRIVATE), 'ignored', path)
  }
  for (const path of ['src/index.ts', '.menagerie/bots/fern/SOUL.md', `${OTTO}/binding.json`, `${OTTO}-2/SOUL.md`]) {
    assert.equal(verdict(path, WORKSPACE), 'ignored', path)
  }
  assert.equal(verdict('history.json', FOLDER), 'ignored')
  const bad: AllowlistTarget = { kind: 'workspace-blueprint', botSlug: '../x' }
  assert.equal(verdict('.menagerie/bots/../x/SOUL.md', bad), 'rejected')
  assert.equal(verdict('SOUL.md', { kind: 'elsewhere' } as never), 'rejected')
})

test('classifies links, folders and special files', () => {
  const result = classifyFiles(
    [
      { path: 'SOUL.md', type: 'symlink' },
      { path: 'skills', type: 'directory' },
      { path: 'skills/a', type: 'symlink' },
      { path: 'skills/a/SKILL.md', type: 'file' },
      { path: 'skills/b/SKILL.md', type: 'file' },
      { path: 'skills/pipe', type: 'other' },
      { path: 'skills/odd', type: 'mystery' as never },
      { path: 'notes.txt', type: 'file' }
    ],
    FOLDER
  )
  assert.deepEqual(result.allowed, ['skills/b/SKILL.md'])
  assert.deepEqual(result.ignored.map((item) => item.path), ['skills', 'notes.txt'])
  assert.deepEqual(
    result.rejected.map((item) => item.path),
    ['SOUL.md', 'skills/a', 'skills/a/SKILL.md', 'skills/pipe', 'skills/odd']
  )
  for (const item of [...result.ignored, ...result.rejected]) assert.match(item.reason, /^[A-Z].*\.$/)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

test('a link also covers paths that spell it differently', () => {
  const file = (path: string): DiscoveredFile => ({ path, type: 'file' })
  for (const [link, child] of [
    ['skills/link', 'skills/LINK/child'],
    ['Skills/link', 'skills/link/child'],
    ['skills/Link', 'skills/link/deep/child'],
    ['skills/link/', 'skills/link/child'],
    ['skills/caf\u00e9', 'skills/CAF\u00c9/child'],
    ['skills/cafe\u0301', 'skills/caf\u00e9/child']
  ] as const) {
    for (const entries of [
      [{ path: link, type: 'symlink' as const }, file(child)],
      [file(child), { path: link, type: 'symlink' as const }]
    ]) {
      const result = classifyFiles(entries, FOLDER)
      assert.deepEqual(result.allowed, [], child)
      assert.ok(result.rejected.some((item) => item.path === child && /Links/.test(item.reason)), child)
    }
  }
  const link: DiscoveredFile = { path: 'skills/link', type: 'symlink' }
  assert.deepEqual(classifyFiles([link, file('skills/links/x')], FOLDER).allowed, ['skills/links/x'])
  assert.equal(classifyFiles([link, file('Skills/link/child')], FOLDER).rejected.length, 2)
})

test('names secret files without flagging ordinary ones', () => {
  assert.match(secretFileReason('a/.env.production')!, /Environment/)
  for (const path of ['MEMORY.md', 'AGENTS.md', 'skills/keyboard.md', 'skills/environment.md']) {
    assert.equal(secretFileReason(path), null, path)
  }
})
