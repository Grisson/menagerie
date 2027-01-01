import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { atomic, bytes, directory, inspect, io } from '../adapters/files/io.ts'
import { botFilesDigest } from '../core/plan.ts'
import { createBotFileStore } from '../adapters/files/bots.ts'
import { createConfigStore } from '../adapters/git/store.ts'
import { createGitRunner, createProcessRunner, type ProcessRunner } from '../adapters/git/runner.ts'
import { createOrcaCli } from '../adapters/orca/cli.ts'
import type { Runner } from '../adapters/orca/discovery.ts'
import { canonicalJson, digestOf, hasCredential, MenagerieError, parseLocalState, parseMenagerieSettings, parseSettings,
  type PlanRequest, type BotBlueprint, type BotManifest, type LocalState, type ValidationResult } from '../core/model.ts'
import { normalizeAbsolutePath, type Platform } from '../core/paths.ts'
import { canonicalRemoteKey } from '../core/remotes.ts'
import type { LocalBotFiles, RunOptions } from '../core/ports.ts'
import { evaluatePrivatePushPolicy, inspectRepoVisibility } from '../security/visibility.ts'

export type Dependencies = {
  userData: string
  botsRoot?: string
  runner: ProcessRunner
  cliRunner?: Runner
}

export function defaults(): Dependencies {
  const home = homedir()
  const root = process.platform === 'win32' ? process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : process.env.XDG_DATA_HOME || join(home, '.local', 'share')
  return { userData: join(root, 'menagerie'), runner: createProcessRunner() }
}

export function valid<T>(result: ValidationResult<T>) {
  if (!result.ok) throw new MenagerieError('invalid_input', result.issues[0].message)
  return result.value
}

export function checkCancelled(options: RunOptions) {
  if (options.signal?.aborted) throw new MenagerieError('cancelled', 'Job cancelled.')
}

export function failure(error: unknown) {
  return error instanceof MenagerieError ? error.toInfo()
    : new MenagerieError('internal', 'Menagerie could not complete the operation.', true).toInfo()
}

type LocalHostState = {
  localState: LocalState
  pendingBlueprints: Record<string, string>
  baseBotManifests: Record<string, BotManifest>
}

export const idle = { signal: null, onSpawn: null }
const clock = { now: Date.now }

const settingKeys = ['privateRepoUrl', 'backupParentDir', 'orcaCliPath'] as const

function legacyIssues(invalid: unknown) {
  return settingKeys.filter(key => Array.isArray(invalid) && invalid.includes(key)).map(key => ({
    path: '$.' + key,
    message: key === 'privateRepoUrl'
      ? 'Enter a private repo URL without passwords or tokens on the Settings tab, or leave it blank and save.'
      : 'Enter a full path on the Settings tab, or leave it blank and save.'
  }))
}

export async function readSettings(orca: OrcaWorkerApi, migrate = false) {
  const saved = await orca.storage.get('settings')
  const settings = valid(parseSettings({}))
  if (saved != null) {
    const parsed = parseMenagerieSettings(saved)
    if (!parsed.ok) return { settings, settingsIssues: parsed.issues }
    return { settings: parsed.value, settingsIssues: legacyIssues(await orca.storage.get('invalidLegacyFields')) }
  }

  let legacy
  try {
    legacy = await orca.settings.get()
  } catch {
    return { settings, settingsIssues: [] }
  }
  // Keep only rejected field names until the user saves. Never store or display rejected values.
  const invalid = []
  for (const key of settingKeys) {
    const field = parseSettings({ [key]: legacy[key] })
    const value = field.ok ? field.value[key] : null
    if (!field.ok || (value && key !== 'privateRepoUrl' &&
      (hasCredential(value) || !normalizeAbsolutePath(value, process.platform as Platform, homedir()).ok))) {
      invalid.push(key)
    } else {
      settings[key] = value
    }
  }
  if (migrate && (invalid.length || Object.values(settings).some(Boolean))) {
    if (invalid.length) await orca.storage.set('invalidLegacyFields', invalid)
    await orca.storage.set('settings', settings)
  }
  return { settings, settingsIssues: legacyIssues(invalid) }
}

export async function runtime(orca: OrcaWorkerApi, deps: Dependencies, options: RunOptions = idle, request?: PlanRequest) {
  const { settings, settingsIssues } = await readSettings(orca)
  const url = settings.privateRepoUrl
  // A settings change must never pair an existing clone or merge base with another URL.
  // A contributor import or standalone publish never owns a private bot's merge base, even for identical slugs.
  const importSource =
    request?.kind === 'import-blueprint'
      ? { repoUrl: request.repoUrl, baseRef: request.baseRef, botSlug: request.botSlug }
      : request?.kind === 'publish-blueprint'
        ? { repoUrl: request.projectRepoUrl, baseRef: request.baseRef, botSlug: request.botSlug }
        : null
  const scope = importSource
    ? canonicalJson(['import', canonicalRemoteKey(importSource.repoUrl), importSource.baseRef]) : url ?? ''
  const key = createHash('sha256').update(scope).digest('hex')
  const stateKey = 'host-' + key
  const stored = await orca.storage.get(stateKey) as (LocalHostState & { baseBotFiles?: Record<string, LocalBotFiles> }) | null
  const host: LocalHostState = {
    localState: stored ? valid(parseLocalState(stored.localState)) : {
      schemaVersion: 1, projects: [], bots: [], lastSyncedCommit: null, lastSyncedAt: null
    },
    pendingBlueprints: Object.assign(Object.create(null), stored?.pendingBlueprints),
    baseBotManifests: Object.assign(Object.create(null), stored?.baseBotManifests)
  }
  const baseDir = join(deps.userData, 'bases-' + key)
  const basePath = (slug: string) => join(baseDir, slug + '.json')
  const baseBotFiles: Record<string, LocalBotFiles> = Object.create(null)
  const writeBase = (slug: string, files: LocalBotFiles) => io(() => {
    directory(baseDir, true)
    atomic(basePath(slug), canonicalJson(files))
    baseBotFiles[slug] = files
  })
  async function readBase(
    slug: string,
    id: string,
    local: LocalBotFiles | null,
    target?: BotBlueprint | null,
    persist = true
  ) {
    const row = host.localState.bots.find(item => item.slug === slug && item.orcaBotId === id)
    if (!row) return
    const files = stored?.baseBotFiles?.[slug] ?? io(() => {
      const path = basePath(slug)
      return directory(baseDir) && inspect(path) ? JSON.parse(bytes(path).toString('utf8')) as LocalBotFiles : null
    })
    // A crash between the file rename and metadata write must never infer deletions.
    if (files && await botFilesDigest(files) === row.syncedDigest) baseBotFiles[slug] = files
    if (!target || !local) return

    // Only adopt a merged publication or a shared snapshot. Keep private memory independent.
    const memory = baseBotFiles[slug]?.memory ?? { index: null, files: [] }
    const adopted = { soul: target.soul, skills: target.skills, memory }
    const digest = await botFilesDigest(adopted)
    const merged = host.pendingBlueprints[slug] === await digestOf(target)
    if (merged || (row.syncedDigest !== digest && await botFilesDigest({ ...local, memory }) === digest)) {
      if (persist) {
        writeBase(slug, adopted)
        row.syncedDigest = digest
        if (merged) delete host.pendingBlueprints[slug]
        await save()
      } else {
        // Preview/prepare must never persist merge bases before collision and availability checks pass.
        baseBotFiles[slug] = adopted
      }
    }
  }
  async function save() {
    // Migrate inline bases from earlier builds on the next successful metadata write.
    if (stored?.baseBotFiles) {
      for (const { slug } of host.localState.bots) {
        if (Object.hasOwn(stored.baseBotFiles, slug)) writeBase(slug, baseBotFiles[slug] ?? stored.baseBotFiles[slug])
      }
      delete stored.baseBotFiles
    }
    await orca.storage.set(stateKey, host)
  }
  async function knownBotOwners(): Promise<Record<string, string[]>> {
    const owners = new Map<string, Set<string>>()
    const add = (bots: readonly { slug: string; orcaBotId: string }[]) => {
      for (const row of bots) {
        let slugs = owners.get(row.orcaBotId)
        if (!slugs) {
          slugs = new Set()
          owners.set(row.orcaBotId, slugs)
        }
        slugs.add(row.slug)
      }
    }
    add(host.localState.bots)
    // Listing the keys also finds scopes saved by v0.2.0, which kept no index of them.
    // Only who owns each bot crosses scopes. Merge bases never do.
    for (const otherKey of await orca.storage.keys()) {
      if (otherKey === stateKey || !/^host-[a-f0-9]{64}$/.test(otherKey)) continue
      const other = await orca.storage.get(otherKey) as LocalHostState | null
      if (!other) continue
      const parsedState = parseLocalState(other.localState)
      if (parsedState.ok) add(parsedState.value.bots)
    }
    const result: Record<string, string[]> = {}
    for (const id of [...owners.keys()].sort()) {
      result[id] = [...owners.get(id)!].sort()
    }
    return result
  }
  const confirmed = async () => {
    const urls = await orca.storage.get('confirmedPrivate')
    return Array.isArray(urls) ? urls.filter((item): item is string => typeof item === 'string') : []
  }
  async function confirm(repoUrl: string) {
    await orca.storage.set('confirmedPrivate', [...new Set([...await confirmed(), repoUrl])])
  }
  const visibility = (repoUrl: string) => inspectRepoVisibility(repoUrl, { runner: deps.runner, clock }, options)
  async function privacy(repoUrl: string) {
    const report = await visibility(repoUrl)
    checkCancelled(options)
    const policy = evaluatePrivatePushPolicy(report, false)
    if (policy.decision === 'refuse') throw new MenagerieError(policy.code, policy.message)
    return policy.decision === 'confirm'
  }
  const store = createConfigStore({
    managedReposDir: join(deps.userData, key), runner: deps.runner, clock,
    isConfirmedPrivate: async address => address === url && (await confirmed()).includes(address)
  })
  return {
    git: createGitRunner({ runner: deps.runner, clock }), appDataDir: deps.userData, url, settings, settingsIssues, options, runner: deps.runner,
    importSource, host, baseBotFiles, readBase, writeBase, save, knownBotOwners, store, visibility, privacy, confirm,
    cli: createOrcaCli({ ...options, orcaCliPath: settings.orcaCliPath, runner: deps.cliRunner }),
    files: createBotFileStore(deps.userData, deps.botsRoot)
  }
}

export type Runtime = Awaited<ReturnType<typeof runtime>>
