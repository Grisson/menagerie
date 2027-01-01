import assert from 'node:assert/strict'
import { readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { JobRecord } from '../../core/model.ts'
import { createJournal } from './journal.ts'

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const job: JobRecord = {
  schemaVersion: 1, id: 'job', kind: 'save', status: 'running', workerInstanceId: 'old',
  startedAt: 0, heartbeatAt: 0, childPid: null, finishedAt: null,
  progress: null, error: null, planDigest: null, publications: [], outcome: null
}

test('new worker recovers only stale running jobs, preserving progress and clearing child pid', async t => {
  const dir = setup(t)
  let time = 30000
  const old = createJournal(dir, 'old', () => time)
  const next = createJournal(dir, 'next', () => time)
  assert.equal(await next.loadJob(), null)
  await old.saveJob(job)
  await old.heartbeat('job', 12345)
  time = 60000
  assert.equal((await next.recover())?.childPid, 12345)
  time = 90000
  assert.equal((await old.recover())?.status, 'running')
  await old.withLock(async () => {
    await assert.rejects(next.recover(), { code: 'job_running' })
  })
  const recovered = await next.recover()
  assert.equal(recovered?.status, 'interrupted')
  assert.equal(recovered?.error?.code, 'interrupted')
  assert.equal(recovered?.finishedAt, time)
  assert.equal(recovered?.childPid, null)
  await assert.rejects(old.heartbeat('job'), { code: 'conflict' })
  assert.deepEqual(await next.recover(), recovered)
})

test('reclaims dead pid locks and releases even on failure', async t => {
  const dir = setup(t)
  const journal = createJournal(dir, 'new')
  mkdirSync(join(dir, 'job.lock'))
  writeFileSync(join(dir, 'job.lock/2147483647-dead'), '2147483647')
  await assert.rejects(journal.withLock(async () => { throw new Error('stopped') }), /stopped/)
  assert.equal(await journal.withLock(async () => 1), 1)
})

test('validates saved records, round trips local state and refuses corrupt JSON', async t => {
  const dir = setup(t)
  const journal = createJournal(dir, 'old')
  assert.equal(await journal.loadState(), null)
  const state = { schemaVersion: 1 as const, lastSyncedCommit: null, lastSyncedAt: null, projects: [], bots: [] }
  await journal.saveState(state)
  assert.deepEqual(await journal.loadState(), state)
  await journal.saveJob(job)
  await assert.rejects(journal.saveJob({ ...job, childPid: 1 }), { code: 'io_failed' })
  assert.deepEqual(await journal.loadJob(), job)
  writeFileSync(join(dir, 'job.json'), '{')
  await assert.rejects(journal.loadJob(), { code: 'io_failed' })
})

test('a foreign token with this PID is stale but active tokens exclude other instances', async t => {
  const dir = setup(t)
  const lock = join(dir, 'job.lock')
  mkdirSync(lock)
  writeFileSync(join(lock, process.pid + '-dead'), JSON.stringify({ pid: process.pid, workerInstanceId: 'old' }))
  const journal = createJournal(dir, 'new')
  await journal.withLock(async () => {
    const owner = JSON.parse(readFileSync(join(lock, readdirSync(lock)[0]), 'utf8'))
    assert.equal(owner.pid, process.pid)
    assert.equal(owner.workerInstanceId, 'new')
    assert.ok(owner.bootAt <= owner.acquiredAt)
    await assert.rejects(createJournal(dir, 'other').recover(), { code: 'job_running', retryable: true })
  })
})

test('live unrelated PID requires both previous boot and a stale heartbeat', async t => {
  const dir = setup(t)
  const lock = join(dir, 'job.lock')
  mkdirSync(lock)
  const pid = process.ppid
  const path = join(lock, pid + '-dead')
  const journal = createJournal(dir, 'new')
  const owner = { pid, workerInstanceId: 'old', acquiredAt: 0, bootId: 'previous' }
  writeFileSync(path, JSON.stringify(owner))
  await journal.saveJob({ ...job, heartbeatAt: Date.now() })
  await assert.rejects(journal.recover(), { code: 'job_running' })
  await journal.saveJob(job)
  writeFileSync(path, JSON.stringify({ ...owner, bootId: null, acquiredAt: Date.now() }))
  await assert.rejects(journal.recover(), { code: 'job_running' })
  writeFileSync(path, JSON.stringify(owner))
  assert.equal((await journal.recover())?.status, 'interrupted')
})

test('a competing owner at release cannot replace a result or an operation error', async t => {
  for (const fail of [true, false]) {
    const dir = setup(t)
    const journal = createJournal(dir, 'new')
    const other = join(dir, 'job.lock', process.ppid + '-beef')
    const result = journal.withLock(async () => {
      writeFileSync(other, String(process.ppid))
      if (fail) throw new Error('original')
      return 42
    })
    if (fail) await assert.rejects(result, /original/)
    else assert.equal(await result, 42)
    assert.equal(readFileSync(other, 'utf8'), String(process.ppid))
  }
})

test('a contender removing the observed token yields retryable job_running', async t => {
  const dir = setup(t)
  const lock = join(dir, 'job.lock')
  const stale = join(lock, '12345-dead')
  mkdirSync(lock)
  writeFileSync(stale, '12345')
  t.mock.method(process, 'kill', () => {
    rmSync(stale)
    writeFileSync(join(lock, '67890-beef'), '67890')
    return true
  })
  await assert.rejects(createJournal(dir, 'new').recover(), { code: 'job_running', retryable: true })
  assert.deepEqual(readdirSync(lock), ['67890-beef'])
})
