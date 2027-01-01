import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { digestOf } from '../../core/model.ts'
import { createBotFileStore } from './bots.ts'

function setup(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'menagerie-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'bots')
  const dir = join(root, 'slug')
  const data = join(temp, 'data')
  mkdirSync(join(dir, 'skills'), { recursive: true })
  writeFileSync(join(dir, 'bot.json'), '{"id":"actual"}')
  writeFileSync(join(dir, 'SOUL.md'), 'old\r\n')
  writeFileSync(join(dir, 'AGENTS.md'), 'private')
  writeFileSync(join(dir, 'MEMORY.md'), 'old memory')
  writeFileSync(join(dir, 'skills', 'one'), Buffer.from([255, 0]))
  const store = createBotFileStore(data, root)
  return { dir, data, temp, store, digest: async () => digestOf(await store.read('actual')) }
}

const patch = { soul: 'new\r\n', skills: null, memory: null }
const skill = { path: 'skills/sub/run', executable: true, encoding: 'utf8' as const, content: 'run\r\n' }

test('resolves by id, reads only portable files and round trips binary skills', async t => {
  const { store } = setup(t)
  assert.equal(await store.read('slug'), null)
  assert.deepEqual(await store.read('actual'), {
    soul: 'old\r\n', memory: { index: 'old memory', files: [] },
    skills: [{ path: 'skills/one', executable: false, encoding: 'base64', content: '/wA=' }]
  })
})

test('rejects the entire write if an unselected file changed', async t => {
  const { dir, store, digest, temp } = setup(t)
  const before = await digest()
  writeFileSync(join(dir, 'MEMORY.md'), 'live edit')
  await assert.rejects(store.write('actual', patch, before), { code: 'conflict' })
  assert.equal(readFileSync(join(dir, 'SOUL.md'), 'utf8'), 'old\r\n')
  assert.deepEqual(readdirSync(temp), ['bots'])
})

test('backs up originals including deletions, replaces atomically and leaves null parts alone', async t => {
  const { dir, data, store, digest } = setup(t)
  const soul = join(dir, 'SOUL.md')
  const inode = statSync(soul).ino
  const change = { ...patch, skills: [skill] }
  assert.deepEqual(await store.write('actual', change, await digest()), {
    changedPaths: ['SOUL.md', 'skills/one', 'skills/sub/run']
  })
  assert.notEqual(statSync(soul).ino, inode)
  const backups = join(data, 'backups')
  const backup = join(backups, readdirSync(backups)[0])
  assert.equal(readFileSync(join(backup, 'SOUL.md'), 'utf8'), 'old\r\n')
  assert.deepEqual(readFileSync(join(backup, 'skills/one')), Buffer.from([255, 0]))
  assert.equal(readFileSync(soul, 'utf8'), 'new\n')
  assert.equal(readFileSync(join(dir, skill.path), 'utf8'), 'run\n')
  assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), 'private')
  assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), 'old memory')
  assert.deepEqual(await store.write('actual', change, await digest()), { changedPaths: [] })
})

test('rejects traversal, protected names and colliding paths before changing soul', async t => {
  const { store, digest, dir } = setup(t)
  const before = await digest()
  for (const path of ['skills/../bot.json', 'CLAUDE.md', '/tmp/x', 'skills/.agents/x', 'skills/SUB/run']) {
    await assert.rejects(store.write('actual', { ...patch, skills: [skill, { ...skill, path }] }, before),
      { code: 'invalid_input' })
  }
  assert.equal(readFileSync(join(dir, 'SOUL.md'), 'utf8'), 'old\r\n')
})

test('ignores agent aliases but refuses nested links and junctions on both read and write', async t => {
  const { dir, temp, store, digest } = setup(t)
  symlinkSync(temp, join(dir, '.claude'), 'junction')
  const before = await digest()
  for (const path of ['skills/sub', 'memory']) {
    symlinkSync(temp, join(dir, path), 'junction')
    await assert.rejects(store.read('actual'), { code: 'io_failed' })
    await assert.rejects(store.write('actual', patch, before), { code: 'io_failed' })
    rmSync(join(dir, path))
  }
})

test('restores binary memory, normalizes text and removes a missing index', async t => {
  const { store, digest } = setup(t)
  const binary = { path: 'memory/raw', content: 'AA0K/w==', encoding: 'base64' as const, executable: false }
  const text = { ...skill, path: 'memory/date/note.md', executable: false }
  const memory = { index: null, files: [binary, text] }
  await store.write('actual', { memory, soul: null, skills: null }, await digest())
  assert.deepEqual((await store.read('actual'))?.memory, {
    index: null, files: [{ ...text, content: 'run\n' }, binary]
  })
})

test('a bot.json symlink cannot redirect discovery and a linked soul is never followed', async t => {
  const { dir, store } = setup(t)
  if (process.platform === 'win32') {
    // Unprivileged Windows processes can create junctions but may not create file symlinks.
    rmSync(join(dir, 'bot.json'))
    symlinkSync(dir, join(dir, 'bot.json'), 'junction')
    assert.equal(await store.read('actual'), null)
    return
  }
  rmSync(join(dir, 'SOUL.md'))
  symlinkSync('AGENTS.md', join(dir, 'SOUL.md'))
  await assert.rejects(store.read('actual'), { code: 'io_failed' })
  rmSync(join(dir, 'bot.json'))
  symlinkSync('AGENTS.md', join(dir, 'bot.json'))
  assert.equal(await store.read('actual'), null)
})

test('ignores crash leftovers in both trees and preserves unrelated temp files', async t => {
  const { dir, store } = setup(t)
  mkdirSync(join(dir, 'memory'))
  for (const folder of ['skills', 'memory']) {
    writeFileSync(join(dir, folder, '.menagerie-abcd.tmp'), 'partial')
    writeFileSync(join(dir, folder, '.12345678-1234-1234-1234-123456789abc.tmp'), 'legacy')
    writeFileSync(join(dir, folder, 'keep.tmp'), 'real')
  }
  const files = await store.read('actual')
  assert.deepEqual(files?.skills.map(file => file.path), ['skills/keep.tmp', 'skills/one'])
  assert.deepEqual(files?.memory.files.map(file => file.path), ['memory/keep.tmp'])
})

test('reserved errors identify the path and root-only names are valid inside skills', async t => {
  const { dir, store, digest } = setup(t)
  const names = ['AGENTS.md', 'CLAUDE.md', 'bot.json']
  for (const path of [...names, 'skills/.agents/private', 'skills/.menagerie-new.tmp']) {
    await assert.rejects(store.write('actual', { ...patch, skills: [{ ...skill, path }] }, await digest()),
      { code: 'invalid_input', message: 'Reserved bot path ' + path })
  }
  const skills = names.map(name => ({ ...skill, path: 'skills/sub/' + name }))
  await store.write('actual', { ...patch, skills }, await digest())
  assert.deepEqual((await store.read('actual'))?.skills.map(file => file.path), skills.map(file => file.path))
  assert.equal(readFileSync(join(dir, 'bot.json'), 'utf8'), '{"id":"actual"}')
})

test('a late conflict after a replace reports partial failure and the backup location', async t => {
  const { dir, store, data, digest } = setup(t)
  const before = await digest()
  const equals = Buffer.prototype.equals
  // Simulate an editor saving the second file after the first rename.
  t.mock.method(Buffer.prototype, 'equals', function (this: Buffer, other: Buffer) {
    if (readFileSync(join(dir, 'SOUL.md'), 'utf8') === 'new\n') {
      writeFileSync(join(dir, 'skills/one'), 'live edit')
    }
    return equals.call(this, other)
  })
  await assert.rejects(store.write('actual', { ...patch, skills: [{ ...skill, path: 'skills/one' }] }, before), error => {
    const backups = join(data, 'backups')
    const backup = join(backups, readdirSync(backups)[0])
    assert.equal((error as { code: string }).code, 'io_failed')
    assert.ok((error as Error).message.includes(backup))
    assert.equal(readFileSync(join(backup, 'SOUL.md'), 'utf8'), 'old\r\n')
    return true
  })
  assert.equal(readFileSync(join(dir, 'skills/one'), 'utf8'), 'live edit')
})

test('identifies only a bot home directly inside the bots folder', async t => {
  const { dir, temp, store } = setup(t)
  assert.deepEqual(await store.identify(dir), { kind: 'bot', orcaBotId: 'actual' })
  assert.deepEqual(await store.identify(temp), { kind: 'outside' })
  assert.deepEqual(await store.identify(join(temp, 'bots')), { kind: 'outside' })
  writeFileSync(join(dir, 'skills', 'bot.json'), '{"id":"actual"}')
  assert.deepEqual(await store.identify(join(dir, 'skills')), { kind: 'invalid' })
  assert.deepEqual(await store.identify(join(temp, 'bots', 'gone')), { kind: 'invalid' })
  assert.deepEqual(await createBotFileStore(temp, join(temp, 'none')).identify(dir), { kind: 'outside' })
})
