import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { uptime } from 'node:os'
import { join } from 'node:path'
import {
  canonicalJson, JOB_HEARTBEAT_INTERVAL_MS, MenagerieError, parseJob, parseJsonText, parseLocalState,
  type JobRecord, type ValidationResult
} from '../../core/model.ts'
import type { LocalStateStore } from '../../core/ports.ts'
import { atomic, bytes, directory, inspect, io } from './io.ts'

function running(): never {
  throw new MenagerieError('job_running', 'Another Menagerie job owns the local lock.', true)
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

// Multiple journal instances in this process must still exclude one another.
const held = new Set<string>()
const staleAfter = 2 * JOB_HEARTBEAT_INTERVAL_MS

function bootIdentity() {
  if (process.platform === 'linux') {
    try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() } catch {
      // Restricted hosts may not expose procfs. Fall back to uptime.
    }
  }
  return null
}

function raced(error: unknown) {
  return ['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')
}

// Publish a populated directory in one rename. A stale-lock contender can only unlink the
// exact owner file it observed, and rmdir cannot remove a replacement owner's populated lock.
function acquire(dir: string, workerInstanceId: string, now: number, loadJob: () => JobRecord | null) {
  directory(dir, true)
  const lock = join(dir, 'job.lock')
  const bootId = bootIdentity()
  const bootAt = now - uptime() * 1000
  if (directory(lock)) {
    try {
      const owners = readdirSync(lock)
      if (owners.length) {
        const token = owners[0]
        const match = /^(\d+)-[a-f0-9-]+$/.exec(token)
        if (owners.length !== 1 || !match || held.has(token)) running()
        const pid = Number(match[1])
        const stale = join(lock, token)
        const stat = inspect(stale)
        if (!stat?.isFile()) running()
        if (pid !== process.pid && alive(pid)) {
          // Legacy owner files contain just the PID. Use their modification time as a fallback.
          let owner
          try {
            owner = JSON.parse(bytes(stale).toString('utf8'))
          } catch (error) {
            if (!inspect(stale)) running()
            throw error
          }
          const previousBoot = bootId && owner?.bootId
            ? owner.bootId !== bootId
            : (owner?.acquiredAt ?? stat.mtimeMs) < bootAt
          if (!previousBoot) running()
          const job = loadJob()
          if (!job || now - job.heartbeatAt < staleAfter) running()
        }
        unlinkSync(stale)
      }
      rmdirSync(lock)
    } catch (error) {
      if (raced(error)) running()
      throw error
    }
  }
  const token = process.pid + '-' + randomUUID()
  const staging = join(dir, token)
  directory(staging, true)
  atomic(join(staging, token), canonicalJson({
    pid: process.pid, workerInstanceId, bootId, bootAt, acquiredAt: now
  }))
  try { renameSync(staging, lock) } catch (error) {
    unlinkSync(join(staging, token))
    rmdirSync(staging)
    if (raced(error) || directory(lock)) running()
    throw error
  }
  held.add(token)
  return () => {
    held.delete(token)
    unlinkSync(join(lock, token))
    try { rmdirSync(lock) } catch (error) {
      if (!raced(error)) throw error
    }
  }
}

function valid<T>(result: ValidationResult<T>) {
  if (!result.ok) throw new MenagerieError('io_failed', 'Invalid local Menagerie record.')
  return result.value
}

export type Journal = LocalStateStore & {
  withLock<T>(operation: () => Promise<T>): Promise<T>
  heartbeat(jobId: string, childPid?: number | null): Promise<JobRecord>
  recover(): Promise<JobRecord | null>
}

export function createJournal(dir: string, workerInstanceId: string, now = Date.now): Journal {
  function load<T>(name: string, parse: (input: unknown) => ValidationResult<T>) {
    return io(() => {
      const path = join(dir, name)
      if (!directory(dir) || !inspect(path)) return null
      return valid(parseJsonText(bytes(path).toString('utf8'), parse))
    })
  }
  function save<T>(name: string, record: ValidationResult<T>) {
    io(() => {
      directory(dir, true)
      atomic(join(dir, name), canonicalJson(valid(record)))
    })
  }
  // Hold withLock for the entire job. The worker schedules heartbeat every 30 s and may
  // also call it on spawn/exit. Keep the read/modify/write synchronous with progress saves.
  const journal: Journal = {
    async loadState() { return load('state.json', parseLocalState) },
    async saveState(state) { save('state.json', parseLocalState(state)) },
    async loadJob() { return load('job.json', parseJob) },
    async saveJob(job) { save('job.json', parseJob(job)) },
    async withLock(operation) {
      const release = io(() => acquire(dir, workerInstanceId, now(), () => load('job.json', parseJob)))
      try { return await operation() } finally { io(release) }
    },
    async heartbeat(jobId, childPid) {
      const job = load('job.json', parseJob)
      if (job?.status !== 'running' || job.workerInstanceId !== workerInstanceId || job.id !== jobId) {
        throw new MenagerieError('conflict', 'This worker no longer owns the running job.')
      }
      job.heartbeatAt = now()
      if (childPid !== undefined) job.childPid = childPid
      save('job.json', parseJob(job))
      return job
    },
    async recover() {
      return journal.withLock(async () => {
        const job = load('job.json', parseJob)
        const time = now()
        if (job?.status !== 'running' || job.workerInstanceId === workerInstanceId ||
            time - job.heartbeatAt < staleAfter) return job
        // A PID alone cannot prove that a surviving process is still our child.
        job.status = 'interrupted'
        job.finishedAt = time
        job.childPid = null
        job.error = new MenagerieError('interrupted', 'The previous Menagerie worker stopped.', true).toInfo()
        save('job.json', parseJob(job))
        return job
      })
    }
  }
  return journal
}
