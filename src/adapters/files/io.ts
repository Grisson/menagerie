import { randomUUID } from 'node:crypto'
import { constants, readFileSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MenagerieError } from '../../core/model.ts'

export function io<T>(operation: () => T): T {
  try { return operation() } catch (error) {
    if (error instanceof MenagerieError) throw error
    throw new MenagerieError('io_failed', 'Could not access local Menagerie or bot files.')
  }
}

export function inspect(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory() && !stat.isFile()) {
    throw new MenagerieError('io_failed', 'Refusing a link or special file.')
  }
  return stat
}

export function directory(path: string, create = false) {
  const stat = inspect(path)
  if (stat && !stat.isDirectory()) throw new MenagerieError('conflict', 'Expected a directory.')
  if (!stat && create) mkdirSync(path, { mode: 0o700 })
  return !!stat || create
}

// O_NOFOLLOW also guards the final component between lstat and open on Unix.
export function bytes(path: string) {
  if (!inspect(path)?.isFile()) throw new MenagerieError('io_failed', 'Expected a regular file.')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try { return readFileSync(fd) } finally { closeSync(fd) }
}

export function isAtomicTemp(name: string) {
  // Also recognize the UUID-only temporary names used by earlier versions.
  return /^\.(?:menagerie-.*|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.tmp$/i.test(name)
}

export function atomic(path: string, data: string | Buffer, mode = 0o600, beforeRename?: () => void) {
  inspect(path)
  const tmp = join(dirname(path), '.menagerie-' + randomUUID() + '.tmp')
  const fd = openSync(tmp, 'wx', mode)
  try {
    try {
      writeFileSync(fd, data)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    beforeRename?.()
    renameSync(tmp, path)
  } catch (error) {
    unlinkSync(tmp)
    throw error
  }
}
