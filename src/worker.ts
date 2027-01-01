import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { mkdir } from 'node:fs/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import { createJournal } from './adapters/files/journal.ts'
import { JOB_HEARTBEAT_INTERVAL_MS, MenagerieError, parseJob, parseMenagerieSettings, parsePlanRequest, parseRepoUrl,
  type JobRecord, type PlanRequest } from './core/model.ts'
import { normalizeAbsolutePath, type Platform } from './core/paths.ts'
import { resolveCurrentBot } from './jobs/current-bot.ts'
import { execute } from './jobs/execute.ts'
import { bareBranch, prepare, type FolderApproval, type Prepared } from './jobs/plan.ts'
import { checkCancelled, defaults, failure, readSettings, runtime, valid, type Dependencies, type Runtime } from './jobs/runtime.ts'
import { doctor, status } from './jobs/status.ts'
import type { Reply } from './protocol.ts'

declare module 'orca' {
  interface PluginRequests {
    'repo.confirmPrivate': { input: { repoUrl: string }; output: Reply<null> }
  }
}

/** The focused bot a preview was made for. null for bulk previews. */
type Scope = { workspaceId: string; orcaBotId: string }
type Preview = { folder: FolderApproval | null; request: PlanRequest; digest: string; shortId: string; scope: Scope | null }

function stale(message = 'Review a new plan before applying changes.'): never {
  throw new MenagerieError('plan_stale', message, true)
}

function onlyBot(request: PlanRequest, { orcaBotId }: Scope) {
  switch (request.kind) {
    case 'save': return !request.projects.length && request.bots.length === 1 && request.bots[0].orcaBotId === orcaBotId
    // Only the saved files tell whose slug this is. `resolvesTo` checks it.
    case 'restore': return !request.projectSlugs.length && request.botSlugs.length === 1
    case 'publish-blueprint': return request.bot.orcaBotId === orcaBotId
    default: return false
  }
}

const resolvesTo = ({ botIds }: Prepared, { orcaBotId }: Scope) =>
  botIds.size === 1 && [...botIds.values()][0] === orcaBotId

export default function activate(orca: OrcaWorkerApi) {
  register(orca, defaults())
}

export function register(orca: OrcaWorkerApi, deps: Dependencies) {
  const workerInstanceId = randomUUID()
  const journal = createJournal(deps.userData, workerInstanceId)
  let preview: Preview | null = null
  let active: { job: JobRecord; controller: AbortController } | null = null

  async function recover() {
    const disk = await journal.loadJob()
    const saved = await orca.storage.get('job')
    const previous = disk ?? (saved === null ? null : valid(parseJob(saved)))
    if (!previous) return null
    try {
      if (!disk) {
        await journal.withLock(async () => {
          if (!await journal.loadJob()) await journal.saveJob(previous)
        })
      }
      // The worker can stop between the journal write and the storage write.
      if (previous.status !== 'running') {
        const parsed = parseJob(saved)
        if (!parsed.ok || parsed.value.id !== previous.id || parsed.value.status !== previous.status) {
          await orca.storage.set('job', previous)
        }
        return previous
      }
      const recovered = await journal.recover()
      if (recovered) await orca.storage.set('job', recovered)
      return recovered
    } catch (error) {
      if (error instanceof MenagerieError && error.code === 'job_running') return previous
      throw error
    }
  }

  let ready: Promise<JobRecord | null> | null = null
  function initialize() {
    return ready ??= mkdir(deps.userData, { recursive: true, mode: 0o700 }).then(() => readSettings(orca, true)).then(recover).catch(error => {
      ready = null
      throw error
    })
  }
  void initialize().catch(() => orca.log('Menagerie could not load the previous job.'))
  async function latest() {
    await initialize()
    if (active) return active.job
    const job = await journal.loadJob()
    return job?.status === 'running' && Date.now() - job.heartbeatAt >= 2 * JOB_HEARTBEAT_INTERVAL_MS
      ? recover() : job
  }

  async function reply<T>(run: () => Promise<T>): Promise<Reply<T>> {
    try { return { ok: true, value: await run() } }
    catch (error) { return { ok: false, error: failure(error) } }
  }
  async function snapshot(refresh: boolean) {
    const job = await latest()
    const r = await runtime(orca, deps)
    if (!refresh || job?.status === 'running') return status(r, job, false)
    return journal.withLock(() => status(r, job, true))
  }
  const getStatus = () => reply(() => snapshot(true))
  const diagnose = () => reply(async () => doctor(await runtime(orca, deps)))
  orca.commands.register('status', getStatus)
  orca.commands.register('doctor', diagnose)
  orca.panels.handle('status.get', getStatus)
  orca.panels.handle('doctor.run', diagnose)
  orca.panels.handle('repo.checkVisibility', input => reply(async () => {
    const r = await runtime(orca, deps)
    return (await r.visibility(valid(parseRepoUrl(input?.repoUrl)))).result
  }))
  orca.panels.handle('repo.confirmPrivate', input => reply(async () => {
    const r = await runtime(orca, deps)
    const url = valid(parseRepoUrl(input?.repoUrl))
    if (url !== r.url) throw new MenagerieError('invalid_input', 'Check the configured URL.')
    await r.privacy(url)
    await r.confirm(url)
    return null
  }))

  function running(): never {
    throw new MenagerieError('job_running', 'A job is already running.', true)
  }

  orca.panels.handle('settings.save', input => reply(async () => {
    if ((await latest())?.status === 'running') running()
    return journal.withLock(async () => {
      const parsed = parseMenagerieSettings(input)
      if (!parsed.ok) {
        const { path } = parsed.issues[0]
        throw new MenagerieError('invalid_input', path === '$.privateRepoUrl'
          ? 'Enter an HTTPS or SSH repository URL without passwords or tokens.'
          : path === '$.backupParentDir' ? 'Enter a full path to the backup folder.'
          : path === '$.orcaCliPath' ? 'Enter a full path to the Orca CLI.'
          : 'Check the settings fields and try again.')
      }
      for (const key of ['backupParentDir', 'orcaCliPath'] as const) {
        const path = parsed.value[key]
        if (path && !normalizeAbsolutePath(path, process.platform as Platform, homedir()).ok) {
          throw new MenagerieError('invalid_input', key === 'backupParentDir'
            ? 'Choose a valid backup folder on this computer.' : 'Choose a valid Orca CLI path on this computer.')
        }
      }
      const previous = await readSettings(orca)
      if (previous.settingsIssues.length || previous.settings.privateRepoUrl !== parsed.value.privateRepoUrl ||
          previous.settings.backupParentDir !== parsed.value.backupParentDir) {
        await orca.storage.set('confirmedPrivate', [])
      }
      await orca.storage.set('settings', parsed.value)
      if (previous.settingsIssues.length) await orca.storage.set('invalidLegacyFields', [])
      preview = null
      return parsed.value
    })
  }))

  const currentBot = (r: Runtime, workspaceId: string | null) =>
    resolveCurrentBot({ host: orca.host, cli: r.cli, files: r.files, localState: r.host.localState }, workspaceId)
  async function isFocused(r: Runtime, { workspaceId, orcaBotId }: Scope) {
    const current = await currentBot(r, workspaceId)
    return current.kind === 'bot' && current.bot.orcaBotId === orcaBotId
  }

  orca.panels.handle('bot.current', input => reply(async () => {
    const workspaceId = input?.workspaceId ?? null
    if (workspaceId !== null && typeof workspaceId !== 'string') throw new MenagerieError('invalid_input', 'Check the workspace.')
    return currentBot(await runtime(orca, deps), workspaceId)
  }))

  async function createPreview(input: unknown, signal: AbortSignal, scope: Scope | null) {
    if ((await latest())?.status === 'running') running()
    return journal.withLock(async () => {
      preview = null
      const request = valid(parsePlanRequest(input))
      if (scope && !onlyBot(request, scope)) throw new MenagerieError('invalid_input', 'Choose only the selected bot.')
      if (request.kind === 'import-blueprint' || request.kind === 'publish-blueprint') {
        request.baseRef = bareBranch(request.baseRef)
      }
      const shortId = randomUUID().slice(0, 8)
      const options = { signal, onSpawn: null }
      const r = await runtime(orca, deps, options, request)
      if (scope && !await isFocused(r, scope)) {
        throw new MenagerieError('conflict', 'Could not confirm the selected bot. Open it in Orca and try again.', true)
      }
      const prepared = await prepare(r, request, shortId)
      const { plan, digest, effects, folder } = prepared
      checkCancelled(options)
      if (scope && !resolvesTo(prepared, scope)) {
        throw new MenagerieError('conflict', 'This backup does not belong to the selected bot.')
      }
      if (!plan.conflicts.length && plan.actions.length) {
        preview = { request, shortId, digest, scope, folder: folder && { snapshot: folder, update: !!effects.backupFolderUpdate } }
      }
      return { plan, digest }
    })
  }
  orca.panels.handle('plan.create', (input, context) => reply(() => createPreview(input, context.signal, null)))
  orca.panels.handle('plan.createForBot', (input, context) => reply(async () => {
    const { workspaceId, orcaBotId, request } = input ?? {}
    if (!workspaceId || typeof workspaceId !== 'string' || !orcaBotId || typeof orcaBotId !== 'string') {
      throw new MenagerieError('invalid_input', 'Choose a bot.')
    }
    return createPreview(request, context.signal, { workspaceId, orcaBotId })
  }))

  async function run(approved: Preview, started: (job: JobRecord) => void) {
    const now = Date.now()
    const controller = new AbortController()
    const job: JobRecord = {
      schemaVersion: 1, id: randomUUID(), workerInstanceId, kind: approved.request.kind,
      status: 'running', startedAt: now, heartbeatAt: now, childPid: null, finishedAt: null,
      progress: null, error: null, planDigest: approved.digest, publications: []
    }
    active = { job, controller }
    // Serialize host writes so an outstanding heartbeat cannot replace a terminal record.
    let writes = Promise.resolve()
    function persist() {
      job.heartbeatAt = Date.now()
      const record = { ...job, publications: [...job.publications] }
      const next = Promise.all([journal.saveJob(record), writes]).then(async () => {
        await orca.storage.set('job', record)
        orca.panels.post('job.changed', record)
      })
      // Even after a transient host error, try to persist the terminal state.
      writes = next.catch(() => {})
      return next
    }
    let persistenceError: MenagerieError | null = null
    function stopOnFailure(error: unknown) {
      persistenceError ??= error instanceof MenagerieError ? error
        : new MenagerieError('io_failed', 'Could not save the job heartbeat.')
      controller.abort()
    }
    const options = {
      signal: controller.signal,
      onSpawn(pid: number) {
        job.childPid = pid
        void journal.heartbeat(job.id, pid).catch(stopOnFailure)
      }
    }
    const timer = setInterval(() => {
      void persist().catch(stopOnFailure)
    }, JOB_HEARTBEAT_INTERVAL_MS)
    let announced = false
    try {
      await persist()
      announced = true
      started({ ...job })
      const r = await runtime(orca, deps, options, approved.request)
      const next = await prepare(r, approved.request, approved.shortId, approved.folder)
      checkCancelled(options)
      if (next.digest !== approved.digest) {
        if (approved.request.kind === 'import-blueprint') {
          throw new MenagerieError('conflict', 'The bot or its blueprint changed. Preview the import again.')
        }
        stale()
      }
      if (approved.scope && !resolvesTo(next, approved.scope)) stale()
      const note = await execute(r, next, async result => {
        job.publications = [...job.publications, result]
        await persist()
      })
      clearInterval(timer)
      await writes
      if (persistenceError) throw persistenceError
      if (note) job.progress = { completed: 1, total: 1, message: note }
      job.status = 'succeeded'
    } catch (error) {
      const info = failure(persistenceError ?? error)
      if (!persistenceError && (controller.signal.aborted || info.code === 'cancelled')) job.status = 'cancelled'
      else {
        job.status = 'failed'
        job.error = info
      }
      if (!announced) throw error
    } finally {
      clearInterval(timer)
      job.finishedAt = Date.now()
      job.childPid = null
      try { await persist() } finally { active = null }
    }
  }

  orca.panels.handle('job.start', input => reply(async () => {
    if ((await latest())?.status === 'running') running()
    const approved = preview
    if (!approved || approved.digest !== input?.planDigest) stale()
    // Resolve after lock acquisition and the first durable record. Re-fetch and re-plan
    // inside the background job so even slow remotes cannot time out the start request.
    return new Promise<JobRecord>((resolve, reject) => {
      void journal.withLock(async () => {
        if (preview !== approved) stale()
        preview = null
        // After this check the job belongs to the approved bot, whatever the user opens next.
        if (approved.scope && !await isFocused(await runtime(orca, deps), approved.scope)) {
          stale('Selected bot changed since preview. Preview again.')
        }
        await run(approved, resolve)
      }).then(async () => {
        const next = await snapshot(false)
        if (!active && next.job?.id === (await latest())?.id) orca.panels.post('status.changed', next)
      }).catch(error => {
        reject(error)
        orca.log(failure(error).message)
      })
    })
  }))

  async function lookup(id: string) {
    const job = await latest()
    if (!job || job.id !== id) throw new MenagerieError('not_found', 'Job not found.')
    return job
  }
  orca.panels.handle('job.get', input => reply(() => lookup(input?.jobId)))
  orca.panels.handle('job.cancel', input => reply(async () => {
    const job = await lookup(input?.jobId)
    if (job.status === 'running') {
      if (active?.job.id !== job.id) running()
      active.controller.abort()
    }
    return job
  }))
}
