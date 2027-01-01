import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { mkdir } from 'node:fs/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import { createJournal } from './adapters/files/journal.ts'
import { hasCredential, JOB_HEARTBEAT_INTERVAL_MS, MenagerieError, parseJob, parseMenagerieSettings, parsePlanRequest, parseRepoUrl,
  type JobOutcome, type JobRecord, type PlanRequest } from './core/model.ts'
import { normalizeAbsolutePath, type Platform } from './core/paths.ts'
import { resolveCurrentBot } from './jobs/current-bot.ts'
import { execute } from './jobs/execute.ts'
import { bareBranch, prepare, type Prepared } from './jobs/plan.ts'
import { checkCancelled, defaults, failure, readSettings, runtime, valid, type Dependencies, type Runtime } from './jobs/runtime.ts'
import { doctor, status } from './jobs/status.ts'
import type { Reply } from './protocol.ts'
import { scanText } from './security/scanner.ts'

declare module 'orca' {
  interface PluginRequests {
    'repo.confirmPrivate': { input: { repoUrl: string }; output: Reply<null> }
  }
}

/** The focused bot a scoped job was started for. null for bulk jobs. */
type Scope = { workspaceId: string; orcaBotId: string }

const MAX_OUTCOME_ITEMS = 100
const MAX_OUTCOME_TEXT = 500

function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value
  let cut = max - 1
  if (cut > 0) {
    const code = value.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut--
  }
  return value.slice(0, cut) + '…'
}

function safeOutcomeText(value: string, fallback = 'Sensitive details hidden.'): string {
  const clean = hasCredential(value) || scanText('outcome', value).length > 0 ? fallback : value
  return truncateUtf16(clean, MAX_OUTCOME_TEXT)
}

function safeBotSlug(value: string | null): string | null {
  if (value === null) return null
  if (value.length > MAX_OUTCOME_TEXT || hasCredential(value) || scanText('outcome', value).length > 0) {
    return null
  }
  return value
}

function capStrings(items: readonly string[]): string[] {
  const mapped = items.slice(0, items.length <= MAX_OUTCOME_ITEMS ? items.length : MAX_OUTCOME_ITEMS - 1)
    .map(item => safeOutcomeText(item))
  if (items.length <= MAX_OUTCOME_ITEMS) return mapped
  return [...mapped, `... and ${items.length - (MAX_OUTCOME_ITEMS - 1)} more`]
}

function capProblems(items: readonly { path: string; message: string }[]): { path: string; message: string }[] {
  const limit = items.length <= MAX_OUTCOME_ITEMS ? items.length : MAX_OUTCOME_ITEMS - 1
  const mapped = items.slice(0, limit).map(({ path, message }) => ({
    path: safeOutcomeText(path, '[redacted]'),
    message: safeOutcomeText(message)
  }))
  if (items.length <= MAX_OUTCOME_ITEMS) return mapped
  return [...mapped, { path: 'summary', message: `... and ${items.length - (MAX_OUTCOME_ITEMS - 1)} more` }]
}

function capSteps(items: readonly { botSlug: string | null; summary: string }[]): { botSlug: string | null; summary: string }[] {
  const limit = items.length <= MAX_OUTCOME_ITEMS ? items.length : MAX_OUTCOME_ITEMS - 1
  const mapped = items.slice(0, limit).map(({ botSlug, summary }) => ({
    botSlug: safeBotSlug(botSlug),
    summary: safeOutcomeText(summary)
  }))
  if (items.length <= MAX_OUTCOME_ITEMS) return mapped
  return [...mapped, { botSlug: null, summary: `... and ${items.length - (MAX_OUTCOME_ITEMS - 1)} more` }]
}

function subjectOf(prepared: Prepared, scope: Scope | null): string | null {
  const { request, orcaBots, projectBlueprint, remoteConfig } = prepared.input
  const single = scope !== null ||
    request.kind === 'import-blueprint' ||
    request.kind === 'publish-blueprint' ||
    (request.kind === 'save' && !request.projects.length && request.bots.length === 1) ||
    (request.kind === 'restore' && !request.projectSlugs.length && request.botSlugs.length === 1)
  if (!single) return null
  if (prepared.botIds.size === 1) {
    const id = [...prepared.botIds.values()][0]
    const bot = orcaBots.find(item => item.id === id)
    if (bot) return bot.name
  }
  if (request.kind === 'import-blueprint') {
    return projectBlueprint?.blueprint.manifest.name ?? request.botSlug
  }
  if (request.kind === 'publish-blueprint') {
    return orcaBots.find(item => item.id === request.bot.orcaBotId)?.name ?? request.botSlug
  }
  if (request.kind === 'save' && request.bots.length === 1) {
    return orcaBots.find(item => item.id === request.bots[0].orcaBotId)?.name ?? request.bots[0].slug
  }
  if (request.kind === 'restore' && request.botSlugs.length === 1) {
    const slug = request.botSlugs[0]
    const remote = remoteConfig?.bots.find(item => item.binding.slug === slug)
    return remote?.blueprint?.manifest.name ?? slug
  }
  return null
}

function conflictHeadline(conflicts: readonly { path: string; message: string }[]): string {
  const secret = conflicts.find(item => /secret_detected/i.test(item.message))
  if (secret) return `${secret.message} Nothing was changed.`
  const first = conflicts[0]
  if (conflicts.length === 1) return `${first.message} Nothing was changed.`
  return `${first.message} (${conflicts.length} problems found. Nothing was changed.)`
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

  async function run(request: PlanRequest, scope: Scope | null, started: (job: JobRecord) => void) {
    const now = Date.now()
    const controller = new AbortController()
    const shortId = randomUUID().slice(0, 8)
    const job: JobRecord = {
      schemaVersion: 1, id: randomUUID(), workerInstanceId, kind: request.kind,
      status: 'running', startedAt: now, heartbeatAt: now, childPid: null, finishedAt: null,
      progress: null, error: null, planDigest: null, publications: [], outcome: null
    }
    active = { job, controller }
    // Serialize host writes so an outstanding heartbeat cannot replace a terminal record.
    let writes = Promise.resolve()
    function persist() {
      job.heartbeatAt = Date.now()
      const record: JobRecord = {
        ...job,
        publications: [...job.publications],
        outcome: job.outcome ? {
          subject: job.outcome.subject,
          problems: [...job.outcome.problems],
          warnings: [...job.outcome.warnings],
          steps: [...job.outcome.steps],
          changes: [...job.outcome.changes]
        } : null
      }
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
      const r = await runtime(orca, deps, options, request)
      const prepared = await prepare(r, request, shortId)
      checkCancelled(options)
      job.planDigest = prepared.digest
      if (scope && !resolvesTo(prepared, scope)) {
        throw new MenagerieError('conflict', 'This backup does not belong to the selected bot.')
      }
      const rawSubject = subjectOf(prepared, scope)
      const subject = rawSubject ? safeOutcomeText(rawSubject, '[redacted]') : null
      if (prepared.plan.conflicts.length > 0) {
        job.outcome = {
          subject,
          problems: capProblems(prepared.plan.conflicts),
          warnings: capStrings(prepared.plan.warnings),
          steps: [],
          changes: []
        }
        throw new MenagerieError('conflict', conflictHeadline(prepared.plan.conflicts))
      }
      // Even identical copies can have a stale merge base or a different local owner.
      const overwrite = request.kind === 'save' ? request.bots.some(bot => bot.overwrite)
        : request.kind === 'restore' && request.overwrite
      if (prepared.plan.actions.length === 0 && !overwrite) {
        clearInterval(timer)
        await writes
        if (persistenceError) throw persistenceError
        const message = request.kind === 'publish-blueprint'
          ? 'The project already has this version of the bot. There is nothing to publish.'
          : 'Everything is already up to date.'
        job.progress = { completed: 1, total: 1, message }
        job.outcome = {
          subject,
          problems: [],
          warnings: capStrings(prepared.plan.warnings),
          steps: [],
          changes: []
        }
        job.status = 'succeeded'
      } else {
        const note = await execute(r, prepared, async result => {
          job.publications = [...job.publications, result]
          await persist()
        })
        clearInterval(timer)
        await writes
        if (persistenceError) throw persistenceError
        const warnings = note ? [...prepared.plan.warnings, note] : prepared.plan.warnings
        const folderSkipped = Boolean(prepared.effects.backupFolderUpdate && note)
        const steps = prepared.plan.actions
          .filter(action => action.needsUser)
          .map(action => ({ botSlug: action.botSlug, summary: action.summary }))
        const changes = prepared.plan.actions
          .filter(action => !action.needsUser && !(folderSkipped && action.kind === 'update-backup-folder'))
          .map(action => action.summary)
        const outcome: JobOutcome = {
          subject,
          problems: [],
          warnings: capStrings(warnings),
          steps: capSteps(steps),
          changes: capStrings(changes)
        }
        job.outcome = outcome
        if (note) job.progress = { completed: 1, total: 1, message: note }
        job.status = 'succeeded'
      }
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

  async function startJob(input: unknown, scope: Scope | null) {
    if ((await latest())?.status === 'running') running()
    const request = valid(parsePlanRequest(input))
    if (scope && !onlyBot(request, scope)) throw new MenagerieError('invalid_input', 'Choose only the selected bot.')
    // Only a scoped job proves which local bot would be replaced.
    if (!scope && request.kind === 'restore' && request.overwrite) {
      throw new MenagerieError('invalid_input', 'Open the bot in Orca to overwrite its local copy.')
    }
    if (request.kind === 'import-blueprint' || request.kind === 'publish-blueprint') {
      request.baseRef = bareBranch(request.baseRef)
    }
    // Resolve after lock acquisition and the first durable record. Plan and validate inside
    // the background job so slow remotes cannot time out the click and Cancel works immediately.
    return new Promise<JobRecord>((resolve, reject) => {
      void journal.withLock(async () => {
        // After this check the job belongs to the focused bot, whatever the user opens next.
        if (scope && !await isFocused(await runtime(orca, deps), scope)) {
          throw new MenagerieError('conflict', 'Selected bot changed. Open the bot in Orca and try again.', true)
        }
        await run(request, scope, resolve)
      }).then(async () => {
        const next = await snapshot(false)
        if (!active && next.job?.id === (await latest())?.id) orca.panels.post('status.changed', next)
      }).catch(error => {
        reject(error)
        orca.log(failure(error).message)
      })
    })
  }

  orca.panels.handle('job.run', input => reply(() => startJob(input, null)))
  orca.panels.handle('job.runForBot', input => reply(async () => {
    const { workspaceId, orcaBotId, request } = input ?? {}
    if (!workspaceId || typeof workspaceId !== 'string' || !orcaBotId || typeof orcaBotId !== 'string') {
      throw new MenagerieError('invalid_input', 'Choose a bot.')
    }
    return startJob(request, { workspaceId, orcaBotId })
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
