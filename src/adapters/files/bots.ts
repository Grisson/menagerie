import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { canonicalJson, MenagerieError, parseBlueprint, parseBotMemory, type PortableFile } from '../../core/model.ts'
import { isContainedWithin, type Platform } from '../../core/paths.ts'
import type { BotFileStore, BotHome, LocalBotFiles } from '../../core/ports.ts'
import { atomic, bytes, directory, inspect, io, isAtomicTemp } from './io.ts'

function conflict(): never {
  throw new MenagerieError('conflict', 'Bot files changed or overlap. Review a new plan.')
}

function locate(root: string, id: string) {
  if (!directory(dirname(root)) || !directory(root)) return null
  let found: string | null = null
  for (const name of readdirSync(root)) {
    const dir = join(root, name)
    if (!lstatSync(dir).isDirectory()) continue
    const path = join(dir, 'bot.json')
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue
    let metadata
    try { metadata = JSON.parse(bytes(path).toString('utf8')) } catch (error) {
      if (error instanceof SyntaxError) continue
      throw error
    }
    if (metadata?.id !== id) continue
    if (found) conflict()
    found = dir
  }
  return found
}

function identify(root: string, path: string): BotHome {
  const platform = process.platform as Platform
  const real = realpathSync.native
  if (!lstatSync(root, { throwIfNoEntry: false })) return { kind: 'outside' }
  // Orca may name the same folder with or without links above the bots folder, as in macOS's /tmp.
  if (![root, real(root)].some(parent => isContainedWithin(path, parent, platform))) return { kind: 'outside' }
  try {
    if (!inspect(path)?.isDirectory() || !isContainedWithin(real(path), real(root), platform)) return { kind: 'invalid' }
    const id = JSON.parse(bytes(join(path, 'bot.json')).toString('utf8'))?.id
    if (typeof id !== 'string' || !id) return { kind: 'invalid' }
    // Save and Restore find the folder by id, so it must be this one.
    const dir = locate(root, id)
    return dir && real(dir) === real(path) ? { kind: 'bot', orcaBotId: id } : { kind: 'invalid' }
  } catch (error) {
    return { kind: error instanceof MenagerieError && error.code === 'conflict' ? 'ambiguous' : 'invalid' }
  }
}

function allowed(path: string) {
  if (/^(AGENTS\.md|CLAUDE\.md|bot\.json)$/i.test(path) ||
      /(^|\/)(\.claude|\.agents)(\/|$)/i.test(path) || path.split('/').some(isAtomicTemp)) {
    throw new MenagerieError('invalid_input', 'Reserved bot path ' + path)
  }
}

const lf = (text: string) => text.replace(/\r\n?/g, '\n')
type Entry = { data: Buffer; executable: boolean }

function decode(data: Buffer) {
  const text = data.toString('utf8')
  return !text.includes('\0') && Buffer.from(text).equals(data) ? text : null
}

function snapshot(dir: string) {
  const entries = new Map<string, Entry>()
  function read(path: string, executable: boolean) {
    const data = bytes(join(dir, path))
    entries.set(path, { data, executable })
    return decode(data)
  }
  function document(path: string) {
    if (!inspect(join(dir, path))) return null
    const text = read(path, false)
    if (text === null) throw new MenagerieError('io_failed', 'Expected a UTF-8 bot document.')
    return text
  }
  function tree(folder: string): PortableFile[] {
    if (!directory(join(dir, folder))) return []
    return readdirSync(join(dir, folder)).flatMap((name): PortableFile[] => {
      if (isAtomicTemp(name)) return []
      const path = folder + '/' + name
      allowed(path)
      const stat = inspect(join(dir, path))
      if (!stat) conflict()
      if (stat.isDirectory()) return tree(path)
      const executable = !!(stat.mode & 0o111)
      const text = read(path, executable)
      return [{ path, executable, encoding: text === null ? 'base64' : 'utf8',
        content: text ?? entries.get(path)!.data.toString('base64') }]
    })
  }
  const sorted = (folder: string) => tree(folder).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const files = {
    soul: document('SOUL.md') ?? '', skills: sorted('skills'),
    memory: { index: document('MEMORY.md'), files: sorted('memory') }
  }
  return { entries, files }
}

// Reuse the core's path, collision and encoding checks. Only the file fields are supplied by callers.
const manifest = {
  schemaVersion: 1, slug: 'local', name: 'Local', purpose: 'Validate files', agent: 'local',
  model: null, effort: null, codeWork: null, questions: null, tools: []
}

function encode(files: LocalBotFiles) {
  for (const file of [...files.skills, ...files.memory.files]) allowed(file.path)
  if (!parseBlueprint({ manifest, soul: files.soul, skills: files.skills }).ok ||
      !parseBotMemory(files.memory).ok) throw new MenagerieError('invalid_input', 'Invalid bot files.')
  const entries = new Map<string, Entry>()
  function document(path: string, value: string | null) {
    if (value !== null) entries.set(path, { data: Buffer.from(lf(value)), executable: false })
  }
  document('SOUL.md', files.soul)
  document('MEMORY.md', files.memory.index)
  for (const { path, content, encoding, executable } of [...files.skills, ...files.memory.files]) {
    entries.set(path, { data: Buffer.from(encoding === 'utf8' ? lf(content) : content, encoding), executable })
  }
  return entries
}

function target(dir: string, path: string, create: boolean) {
  if (!directory(dir)) conflict()
  const parts = path.split('/')
  const name = parts.pop()!
  for (const part of parts) {
    dir = join(dir, part)
    if (!directory(dir, create)) return null
  }
  return join(dir, name)
}

function check(dir: string, path: string, before: Entry | undefined) {
  const file = target(dir, path, false)
  const stat = file && inspect(file)
  if (!before) {
    if (stat) conflict()
  } else {
    if (!file || !stat || !stat.isFile() || !bytes(file).equals(before.data)) conflict()
    if (path.includes('/') && !!(stat.mode & 0o111) !== before.executable) conflict()
  }
}

export function createBotFileStore(userData: string, root = join(homedir(), '.orca', 'bots')): BotFileStore {
  return {
    async read(id) {
      return io(() => {
        const dir = locate(root, id)
        return dir ? snapshot(dir).files : null
      })
    },
    async identify(path) {
      return io(() => identify(root, path))
    },
    async write(id, patch, expectedDigest) {
      return io(() => {
        const dir = locate(root, id)
        if (!dir) conflict()
        const { entries, files } = snapshot(dir)
        // Synchronous equivalent of digestOf, so no await separates the check from the writes.
        function verify(current: LocalBotFiles) {
          const hash = createHash('sha256').update(canonicalJson(current)).digest('hex')
          if ('sha256:' + hash !== expectedDigest) conflict()
        }
        verify(files)
        const next = encode({
          soul: patch.soul ?? files.soul, skills: patch.skills ?? files.skills, memory: patch.memory ?? files.memory
        })
        const changedPaths = [...new Set([...entries.keys(), ...next.keys()])].filter(path => {
          const part = path === 'SOUL.md' ? 'soul' : path.startsWith('skills/') ? 'skills' : 'memory'
          if (patch[part] === null) return false
          const old = entries.get(path)
          const value = next.get(path)
          return !old || !value || !old.data.equals(value.data) || (process.platform !== 'win32' && old.executable !== value.executable)
        }).sort()
        if (!changedPaths.length) return { changedPaths }
        for (const path of changedPaths) check(dir, path, entries.get(path))
        directory(userData, true)
        const backups = join(userData, 'backups')
        directory(backups, true)
        const backup = join(backups, Date.now() + '-' + randomUUID() + '-' + basename(dir))
        directory(backup, true)
        for (const path of changedPaths) {
          const old = entries.get(path)
          if (old) atomic(target(backup, path, true)!, old.data, old.executable ? 0o700 : 0o600)
        }
        if (locate(root, id) !== dir) conflict()
        verify(snapshot(dir).files)
        let changed = false
        try {
          for (const path of changedPaths) {
            check(dir, path, entries.get(path))
            const file = target(dir, path, true)!
            const value = next.get(path)
            if (value) {
              atomic(file, value.data, value.executable ? 0o700 : 0o600,
                () => check(dir, path, entries.get(path)))
            } else unlinkSync(file)
            changed = true
          }
        } catch (error) {
          if (!changed) throw error
          throw new MenagerieError('io_failed', 'Bot files partially updated. Originals are in ' + backup)
        }
        return { changedPaths }
      })
    }
  }
}
