// Pure deterministic dry-run planner for connect, save, restore, bot blueprint import, and PR publishing.
// Runs on both Node and Bun: no `orca` or `node:*` imports here.
// All returned DTOs are strict JSON: absent values are always `null`, never `undefined`.
import {
  MenagerieError,
  SCHEMA_VERSION,
  canonicalJson,
  digestOf,
  hasCredential,
  parseBlueprint,
  parsePlanRequest,
  parsePrivateConfig,
  parseProject,
  parseSlug,
  parseWorkspacePublication,
  publicationBranch,
  repoPaths
} from './model.ts'
import type {
  BotBlueprint,
  BotManifest,
  BotMemory,
  BotSource,
  BotTool,
  LocalState,
  MenagerieSettings,
  Plan,
  PlanAction,
  PlanRequest,
  PortableFile,
  PrivateBot,
  PrivateConfig,
  ProjectSpec,
  WorkspacePublication
} from './model.ts'
import type {
  AvailableAgentInfo,
  ConfigRepoStatus,
  LocalBotFiles,
  OrcaBot,
  OrcaBotLaunch,
  OrcaRepo
} from './ports.ts'
import { githubPullRequestUrl, parseRemote, remotesEqual } from './remotes.ts'
import {
  findPathCollisions,
  pathsEqual,
  resolveProjectPath
} from './paths.ts'
import type { Platform } from './paths.ts'
import {
  factsToForget,
  isInitialBotSoul,
  isStarterMemory,
  mergeMemoryIndex,
  mergePortableFiles,
  mergeTextFile,
  normalizeLineEndings,
  type PortableFilesMergeResult
} from './merge.ts'
import { resolveBotPurpose } from './purpose.ts'

export type ExistingFolderInfo = {
  exists: boolean
  isEmpty: boolean
  isGitRepo: boolean
  remoteUrl: string | null
}

export type WorkspaceSourceSnapshot = {
  baseRef: string
  workspaceBaseRevision: string
  projectManifestMissing?: boolean
  blueprint: BotBlueprint | null
  /** Optional 6-12 lowercase alphanumeric short id; derived deterministically when null. */
  shortId: string | null
}

export type BackupFolderState =
  | 'not_created'
  | 'up_to_date'
  | 'behind'
  | 'dirty'
  | 'diverged'
  | 'conflict'

export type BackupFolderStatus = {
  path: string
  state: BackupFolderState
  detail: string
}

export type ProjectBlueprintInput = {
  repoUrl: string
  baseRef: string
  botSlug: string
  /** Optional commit SHA the bot blueprint was read from (included in localDigest when present). */
  revision?: string | null
  blueprint: BotBlueprint
}

export type PlanInput = {
  request: PlanRequest
  settings: MenagerieSettings
  platform: Platform
  homeDir: string | null
  repoStatus: ConfigRepoStatus | null
  remoteConfig: PrivateConfig | null
  privateManifestMissing?: boolean
  missingSupport?: readonly string[]
  localState: LocalState | null
  orcaRepos: readonly OrcaRepo[]
  orcaBots: readonly OrcaBot[]
  /** Local bot files keyed by `OrcaBot.id` (exact output of `BotFileStore.read`). */
  localBotFiles: Readonly<Record<string, LocalBotFiles | null>>
  /** Existing bot-owned tool names keyed by `OrcaBot.id`. */
  localBotTools: Readonly<Record<string, readonly string[]>>
  /** Inspected local folder state keyed by resolved path (or project slug fallback). */
  existingFolders: Readonly<Record<string, ExistingFolderInfo>>
  /** Project repository bot blueprint snapshots keyed by bot slug (destination on save, source on restore). */
  workspaceSources: Readonly<Record<string, WorkspaceSourceSnapshot>>
  /**
   * Optional existing saved owner's workspace blueprint snapshots keyed by bot slug.
   * Kept separate from `workspaceSources` when switching a workspace bot to a different project
   * so slug ownership is verified against the current owner rather than the destination project.
   */
  existingWorkspaceSources?: Readonly<Record<string, WorkspaceSourceSnapshot | null>>
  /**
   * Last-synced bot files per bot slug for 3-way merge.
   * Absent or `null` means first sync / after reinstall (never infers MEMORY.md deletions).
   * Ignored unless `localState.bots[slug]?.orcaBotId` matches the current local bot's id.
   */
  baseBotFiles: Readonly<Record<string, LocalBotFiles | null>>
  /**
   * Optional last-applied bot manifest per bot slug.
   * Ignored unless `localState.bots[slug]?.orcaBotId` matches the current local bot's id.
   * Lets restore skip redundant `configure-bot` actions when unobservable fields (`model`,
   * `effort`, and unreported `choices`) already match the last applied manifest.
   */
  baseBotManifests?: Readonly<Record<string, BotManifest | null>>
  /** Optional visible backup folder status when `settings.backupParentDir` is configured. */
  backupFolder?: BackupFolderStatus | null
  /** Optional shared bot blueprint loaded for a direct contributor `import-blueprint` request. */
  projectBlueprint?: ProjectBlueprintInput | null
  /** Source of a verified merge base loaded from isolated contributor import state. */
  importBaseProvenance?: Pick<ProjectBlueprintInput, 'repoUrl' | 'baseRef' | 'botSlug'> | null
  /** Optional list of agents and models available in Orca on this computer (`orca agent models --json`). */
  availableAgents?: readonly AvailableAgentInfo[] | null
  /**
   * Optional cross-scope bot ownership map (`orcaBotId -> owning slugs`) across all saved import
   * scopes and private sync, used to block importing a different slug onto an already-owned local
   * bot while keeping merge bases strictly isolated per `(repoUrl, baseRef)`.
   */
  knownBotOwners?: Readonly<Record<string, readonly string[]>> | null
  /** Optional digest helper; defaults to `model.digestOf` (Web Crypto SHA-256). */
  digestFn?: (value: unknown) => Promise<string>
}

export type ProjectCloneEffect = {
  slug: string
  repoUrl: string
  targetPath: string
  baseRef: string | null
}

export type ProjectRegisterEffect = {
  slug: string
  targetPath: string
  baseRef: string | null
}

export type BotOfferEffect = {
  botSlug: string
  name: string
  purpose: string
  agent: string
  model: string | null
  effort: string | null
  codeWork: 'self' | 'workers' | null
  questions: 'chat' | 'needs-you' | null
  tools: BotTool[]
  hasMemory: boolean
  skillCount: number
}

export type BotRestoreEffect = {
  botSlug: string
  orcaBotId: string
  botName: string
  launch: OrcaBotLaunch | null
  toolsToAdd: { name: string; target: string }[]
  filesToWrite: {
    soul: string | null
    skills: PortableFile[] | null
    memory: BotMemory | null
  } | null
  /** Explicit lines deleted on remote that apply must pass to `orca bot memory forget`. */
  forgetFacts: string[]
  changedLocalPaths: string[]
  /**
   * Digest of the exact raw `LocalBotFiles` returned by `BotFileStore.read(orcaBotId)` (preserving
   * raw line endings and file order) to pass as `expectedDigest` to `BotFileStore.write`.
   */
  expectedLocalDigest: string
}

export type WorkspacePublishEffect = {
  publication: WorkspacePublication
  blueprint: BotBlueprint
  pullRequestUrl: string | null
}

export type BackupFolderUpdateEffect = {
  path: string
  mode: 'clone' | 'fast-forward'
}

export type PlanEffects = {
  connectRepoUrl: string | null
  backupFolderUpdate: BackupFolderUpdateEffect | null
  nextPrivateConfig: PrivateConfig | null
  privateConfigChangedPaths: string[]
  workspaceBlueprints: WorkspacePublishEffect[]
  projectClones: ProjectCloneEffect[]
  projectRegistrations: ProjectRegisterEffect[]
  botOffers: BotOfferEffect[]
  botUpdates: BotRestoreEffect[]
}

export type PlanBuildResult = {
  plan: Plan
  digest: string
  effects: PlanEffects
}

type DigestFn = (value: unknown) => Promise<string>

function emptyEffects(): PlanEffects {
  return {
    connectRepoUrl: null,
    backupFolderUpdate: null,
    nextPrivateConfig: null,
    privateConfigChangedPaths: [],
    workspaceBlueprints: [],
    projectClones: [],
    projectRegistrations: [],
    botOffers: [],
    botUpdates: []
  }
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortStrings(values: readonly string[]): string[] {
  return [...values].sort(compareStrings)
}

function sortPortableFiles(files: readonly PortableFile[]): PortableFile[] {
  return files
    .map((file) => ({
      path: file.path,
      encoding: file.encoding,
      content: file.encoding === 'utf8' ? normalizeLineEndings(file.content) : file.content,
      executable: file.executable
    }))
    .sort((a, b) => compareStrings(a.path, b.path))
}

function normalizeBotMemory(memory: BotMemory): BotMemory {
  return {
    index: memory.index === null ? null : normalizeLineEndings(memory.index),
    files: sortPortableFiles(memory.files)
  }
}

function normalizeManifest(manifest: BotManifest): BotManifest {
  return {
    ...manifest,
    tools: [...manifest.tools].sort((a, b) =>
      compareStrings(a.name.toLowerCase(), b.name.toLowerCase())
    )
  }
}

export function normalizeBlueprint(blueprint: BotBlueprint): BotBlueprint {
  return {
    manifest: normalizeManifest(blueprint.manifest),
    soul: normalizeLineEndings(blueprint.soul),
    skills: sortPortableFiles(blueprint.skills)
  }
}

function normalizeLocalBotFiles(files: LocalBotFiles): LocalBotFiles {
  return {
    soul: normalizeLineEndings(files.soul),
    skills: sortPortableFiles(files.skills),
    memory: normalizeBotMemory(files.memory)
  }
}

/**
 * Computes a normalized SHA-256 digest of a bot's local files (`SOUL.md`, `skills/**`,
 * `MEMORY.md`, `memory/**`) with LF line endings and sorted file lists, suitable for
 * `LocalState.bots[].syncedDigest`.
 *
 * Note: `BotFileStore.write(..., expectedDigest)` compares against `digestOf(read(...))` on the
 * exact unnormalized `LocalBotFiles` object; `BotRestoreEffect.expectedLocalDigest` computes that
 * raw digest directly.
 */
export function botFilesDigest(
  files: LocalBotFiles,
  digestFn: DigestFn = digestOf
): Promise<string> {
  return digestFn(normalizeLocalBotFiles(files))
}

function sameBotSource(a: BotSource, b: BotSource): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'private') return true
  return b.kind === 'workspace' && a.projectSlug === b.projectSlug && a.path === b.path
}

/** Takes every remote file and drops local-only ones. Only the remote files can collide. */
function replacePortableFiles(
  local: readonly PortableFile[],
  remote: readonly PortableFile[]
): PortableFilesMergeResult {
  const { files, conflicts } = mergePortableFiles({ base: null, local: null, remote })
  const before = new Map(local.map((file) => [file.path, canonicalJson(file)]))
  const after = new Map(files.map((file) => [file.path, canonicalJson(file)]))
  const localChangedPaths = sortStrings([...new Set([...before.keys(), ...after.keys()])]).filter(
    (path) => before.get(path) !== after.get(path)
  )
  return { files, conflicts, localChangedPaths, remoteChangedPaths: [] }
}

/**
 * Only returns the stored 3-way merge base when `localState.bots[slug]?.orcaBotId` matches the
 * current local Orca bot id; otherwise returns `null` so a deleted-and-recreated bot never infers
 * deletions from a stale prior instance.
 */
function resolveEffectiveBaseBotFiles(
  input: PlanInput,
  botSlug: string,
  currentOrcaBotId: string
): LocalBotFiles | null {
  const localBotState = input.localState?.bots.find((b) => b.slug === botSlug) ?? null
  if (localBotState === null || localBotState.orcaBotId !== currentOrcaBotId) {
    return null
  }
  const raw = input.baseBotFiles[botSlug] ?? null
  return raw === null ? null : normalizeLocalBotFiles(raw)
}

/**
 * Only returns the stored last-applied manifest when `localState.bots[slug]?.orcaBotId` matches
 * the current local Orca bot id; otherwise returns `null` so a deleted-and-recreated bot always
 * re-applies its desired launch and work-choice settings.
 */
function resolveEffectiveBaseBotManifest(
  input: PlanInput,
  botSlug: string,
  currentOrcaBotId: string
): BotManifest | null {
  const localBotState = input.localState?.bots.find((b) => b.slug === botSlug) ?? null
  if (localBotState === null || localBotState.orcaBotId !== currentOrcaBotId) {
    return null
  }
  const raw = input.baseBotManifests?.[botSlug] ?? null
  return raw === null ? null : normalizeManifest(raw)
}

function normalizePrivateConfig(config: PrivateConfig): PrivateConfig {
  return {
    manifest: { schemaVersion: SCHEMA_VERSION, kind: 'menagerie' },
    projects: [...config.projects].sort((a, b) => compareStrings(a.slug, b.slug)),
    bots: [...config.bots]
      .map((bot) => ({
        binding: bot.binding,
        blueprint: bot.blueprint === null ? null : normalizeBlueprint(bot.blueprint),
        memory: normalizeBotMemory(bot.memory)
      }))
      .sort((a, b) => compareStrings(a.binding.slug, b.binding.slug))
  }
}

function diffPrivateConfigPaths(before: PrivateConfig | null, after: PrivateConfig): string[] {
  const changed = new Set<string>()
  const prev = before === null ? null : normalizePrivateConfig(before)
  const next = normalizePrivateConfig(after)

  if (prev === null || canonicalJson(prev.manifest) !== canonicalJson(next.manifest)) {
    changed.add(repoPaths.manifest)
  }

  const prevProjects = new Map((prev?.projects ?? []).map((p) => [p.slug, p]))
  const nextProjects = new Map(next.projects.map((p) => [p.slug, p]))
  for (const slug of new Set([...prevProjects.keys(), ...nextProjects.keys()])) {
    const a = prevProjects.get(slug) ?? null
    const b = nextProjects.get(slug) ?? null
    if (canonicalJson(a) !== canonicalJson(b)) {
      changed.add(repoPaths.project(slug))
    }
  }

  const prevBots = new Map((prev?.bots ?? []).map((b) => [b.binding.slug, b]))
  const nextBots = new Map(next.bots.map((b) => [b.binding.slug, b]))
  for (const slug of new Set([...prevBots.keys(), ...nextBots.keys()])) {
    const a = prevBots.get(slug) ?? null
    const b = nextBots.get(slug) ?? null

    if (canonicalJson(a?.binding ?? null) !== canonicalJson(b?.binding ?? null)) {
      changed.add(repoPaths.botBinding(slug))
    }

    const bpDir = repoPaths.privateBlueprint(slug)
    const aBp = a?.blueprint ?? null
    const bBp = b?.blueprint ?? null
    if (canonicalJson(aBp?.manifest ?? null) !== canonicalJson(bBp?.manifest ?? null)) {
      changed.add(`${bpDir}/bot.json`)
    }
    if ((aBp?.soul ?? null) !== (bBp?.soul ?? null)) {
      changed.add(`${bpDir}/SOUL.md`)
    }
    diffPortableFileList(bpDir, aBp?.skills ?? [], bBp?.skills ?? [], changed)

    const aMem = a?.memory ?? { index: null, files: [] }
    const bMem = b?.memory ?? { index: null, files: [] }
    if (aMem.index !== bMem.index) {
      changed.add(repoPaths.botMemoryIndex(slug))
    }
    diffPortableFileList(`bots/${slug}`, aMem.files, bMem.files, changed)
  }

  return sortStrings(Array.from(changed))
}

function diffPortableFileList(
  prefix: string,
  before: readonly PortableFile[],
  after: readonly PortableFile[],
  changed: Set<string>
): void {
  const prevMap = new Map(before.map((f) => [f.path, f]))
  const nextMap = new Map(after.map((f) => [f.path, f]))
  for (const path of new Set([...prevMap.keys(), ...nextMap.keys()])) {
    const a = prevMap.get(path) ?? null
    const b = nextMap.get(path) ?? null
    if (canonicalJson(a) !== canonicalJson(b)) {
      changed.add(`${prefix}/${path}`)
    }
  }
}

/**
 * Looks up inspected local folder info for `targetPath` (or `projectSlug` fallback).
 * Returns `null` when the folder was not inspected; callers must fail closed rather than
 * assuming the folder is missing.
 */
function lookupFolderInfo(
  existingFolders: Readonly<Record<string, ExistingFolderInfo>>,
  targetPath: string,
  projectSlug: string,
  platform: Platform,
  homeDir: string | null
): ExistingFolderInfo | null {
  if (Object.hasOwn(existingFolders, targetPath)) {
    return existingFolders[targetPath]!
  }
  for (const [key, info] of Object.entries(existingFolders)) {
    if (pathsEqual(key, targetPath, platform, homeDir)) return info
  }
  if (Object.hasOwn(existingFolders, projectSlug)) {
    return existingFolders[projectSlug]!
  }
  return null
}

function shortIdFromDigest(digest: string): string {
  const hex = digest.startsWith('sha256:') ? digest.slice(7) : digest
  const clean = hex.toLowerCase().replace(/[^a-z0-9]/g, '')
  return clean.slice(0, 8).padEnd(8, '0')
}

function deriveProjectSlugFromUrl(repoUrl: string): string {
  const parsed = parseRemote(repoUrl)
  const raw = parsed.ok ? (parsed.value.segments.at(-1) ?? '') : ''
  const candidate = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '')
  return parseSlug(candidate).ok ? candidate : 'project'
}

function relevantAvailableAgentsForDigest(
  availableAgents: readonly AvailableAgentInfo[] | null | undefined,
  effects: PlanEffects,
  orcaBots: readonly OrcaBot[]
): { agent: string; models: string[]; modelsKnown: boolean }[] | null {
  if (availableAgents === undefined || availableAgents === null) return null
  const orcaBotsById = new Map(orcaBots.map((bot) => [bot.id, bot]))
  const neededAgents = new Set<string>()
  for (const offer of effects.botOffers) {
    neededAgents.add(offer.agent.toLowerCase())
  }
  for (const update of effects.botUpdates) {
    if (update.launch === null) continue
    const agent = update.launch.agent ?? orcaBotsById.get(update.orcaBotId)?.agent ?? null
    if (agent !== null) neededAgents.add(agent.toLowerCase())
  }
  if (neededAgents.size === 0) return null
  return [...availableAgents]
    .filter((entry) => neededAgents.has(entry.agent.toLowerCase()))
    .map((entry) => ({
      agent: entry.agent.toLowerCase(),
      models: sortStrings(entry.models),
      modelsKnown: entry.modelsKnown
    }))
    .sort((a, b) => compareStrings(a.agent, b.agent))
}

function safeConflictValue(value: string): string {
  return hasCredential(value) ? '[redacted]' : value
}

function checkAgentAndModelAvailability(params: {
  availableAgents: readonly AvailableAgentInfo[] | null | undefined
  botSlug: string
  botName: string
  requiredAgent: string
  requiredModel: string | null
  conflicts: { path: string; message: string }[]
}): boolean {
  const { availableAgents, botSlug, botName, requiredAgent, requiredModel, conflicts } = params
  if (availableAgents === undefined || availableAgents === null) return true
  const agentEntry =
    availableAgents.find((a) => a.agent.toLowerCase() === requiredAgent.toLowerCase()) ?? null
  if (agentEntry === null) {
    conflicts.push({
      path: repoPaths.botBinding(botSlug),
      message: `Agent "${safeConflictValue(requiredAgent)}" is not installed or available on this computer for bot "${safeConflictValue(botName)}". Install it in Orca first.`
    })
    return false
  }
  if (
    requiredModel !== null &&
    requiredModel.toLowerCase() !== 'default' &&
    agentEntry.modelsKnown
  ) {
    const modelAvailable = agentEntry.models.some(
      (model) => model.toLowerCase() === requiredModel.toLowerCase()
    )
    if (!modelAvailable) {
      conflicts.push({
        path: repoPaths.botBinding(botSlug),
        message: `Model "${safeConflictValue(requiredModel)}" is not available for agent "${safeConflictValue(requiredAgent)}" on this computer for bot "${safeConflictValue(botName)}".`
      })
      return false
    }
  }
  return true
}

function normalizeWorkspaceSourceForDigest(
  snapshot: WorkspaceSourceSnapshot | null
): {
  baseRef: string
  workspaceBaseRevision: string
  projectManifestMissing?: boolean
  blueprint: BotBlueprint | null
  shortId: string | null
} | null {
  if (snapshot === null) return null
  return {
    baseRef: snapshot.baseRef,
    workspaceBaseRevision: snapshot.workspaceBaseRevision,
    ...(snapshot.projectManifestMissing ? { projectManifestMissing: true } : {}),
    blueprint: snapshot.blueprint === null ? null : normalizeBlueprint(snapshot.blueprint),
    shortId: snapshot.shortId
  }
}

function backupFolderWarningMessage(backupFolder: BackupFolderStatus): string {
  const detail = backupFolder.detail.trim()
  if (detail !== '') return detail
  switch (backupFolder.state) {
    case 'dirty':
      return `Visible backup folder at ${backupFolder.path} has hand edits and will be left untouched. Run git commit and git push there when you want those edits to join backups.`
    case 'diverged':
      return `Visible backup folder at ${backupFolder.path} has diverged from the private repository and will be left untouched. Run git commit and git push (or reconcile your branch) there when you want those edits to join backups.`
    case 'conflict':
      return `Visible backup folder at ${backupFolder.path} conflicts with another folder or repository and will be left untouched.`
    default:
      return `Visible backup folder at ${backupFolder.path} cannot be updated automatically and will be left untouched.`
  }
}

function planBackupFolderUpdate(params: {
  settings: MenagerieSettings
  backupFolder: BackupFolderStatus | null | undefined
  canMutate: boolean
  willPushNewCommit: boolean
  canClone: boolean
  actions: PlanAction[]
  warnings: string[]
  effects: PlanEffects
}): { path: string; state: BackupFolderState; mode: 'clone' | 'fast-forward' | null } | null {
  const {
    settings,
    backupFolder,
    canMutate,
    willPushNewCommit,
    canClone,
    actions,
    warnings,
    effects
  } = params
  if (settings.backupParentDir === null || backupFolder === undefined || backupFolder === null) {
    return null
  }
  switch (backupFolder.state) {
    case 'not_created': {
      if (!canMutate || (!canClone && !willPushNewCommit)) {
        return { path: backupFolder.path, state: backupFolder.state, mode: null }
      }
      effects.backupFolderUpdate = { path: backupFolder.path, mode: 'clone' }
      actions.push({
        id: 'update-backup-folder',
        kind: 'update-backup-folder',
        projectSlug: null,
        botSlug: null,
        paths: [backupFolder.path],
        summary: `Clone visible backup folder into ${backupFolder.path}`,
        needsUser: false
      })
      return { path: backupFolder.path, state: backupFolder.state, mode: 'clone' }
    }
    case 'behind': {
      if (!canMutate) {
        return { path: backupFolder.path, state: backupFolder.state, mode: null }
      }
      effects.backupFolderUpdate = { path: backupFolder.path, mode: 'fast-forward' }
      actions.push({
        id: 'update-backup-folder',
        kind: 'update-backup-folder',
        projectSlug: null,
        botSlug: null,
        paths: [backupFolder.path],
        summary: `Fast-forward visible backup folder at ${backupFolder.path}`,
        needsUser: false
      })
      return { path: backupFolder.path, state: backupFolder.state, mode: 'fast-forward' }
    }
    case 'up_to_date': {
      if (!canMutate || !willPushNewCommit) {
        return { path: backupFolder.path, state: backupFolder.state, mode: null }
      }
      effects.backupFolderUpdate = { path: backupFolder.path, mode: 'fast-forward' }
      actions.push({
        id: 'update-backup-folder',
        kind: 'update-backup-folder',
        projectSlug: null,
        botSlug: null,
        paths: [backupFolder.path],
        summary: `Fast-forward visible backup folder at ${backupFolder.path}`,
        needsUser: false
      })
      return { path: backupFolder.path, state: backupFolder.state, mode: 'fast-forward' }
    }
    case 'dirty':
    case 'diverged':
    case 'conflict': {
      warnings.push(backupFolderWarningMessage(backupFolder))
      return { path: backupFolder.path, state: backupFolder.state, mode: null }
    }
  }
}

async function buildConnectPlan(
  input: PlanInput,
  digestFn: DigestFn
): Promise<PlanBuildResult> {
  const conflicts: { path: string; message: string }[] = []
  const warnings: string[] = []
  const actions: PlanAction[] = []
  const effects = emptyEffects()

  const repoUrl = input.settings.privateRepoUrl
  if (repoUrl === null) {
    conflicts.push({
      path: 'settings.privateRepoUrl',
      message: 'Private repository URL is not configured.'
    })
  } else {
    const parsed = parseRemote(repoUrl)
    if (!parsed.ok) {
      conflicts.push({
        path: 'settings.privateRepoUrl',
        message: parsed.issues[0]?.message ?? 'Private repository URL is invalid.'
      })
    }
  }

  if (input.repoStatus !== null) {
    if (input.repoStatus.dirty) {
      warnings.push('Private repository checkout has uncommitted local changes.')
    }
    if (input.repoStatus.behind > 0) {
      warnings.push(
        `Private repository checkout is behind remote by ${input.repoStatus.behind} commit(s).`
      )
    }
  } else if (conflicts.length === 0 && repoUrl !== null) {
    effects.connectRepoUrl = repoUrl
    actions.push({
      id: 'connect-repo',
      kind: 'connect-repo',
      projectSlug: null,
      botSlug: null,
      paths: [repoPaths.manifest],
      summary: 'Connect and initialize private Menagerie repository',
      needsUser: false
    })
  }

  const backupFolderDigest = planBackupFolderUpdate({
    settings: input.settings,
    backupFolder: input.backupFolder,
    canMutate: conflicts.length === 0,
    willPushNewCommit: effects.connectRepoUrl !== null,
    canClone: input.repoStatus !== null, // Connect can also clone an unborn mirror.
    actions,
    warnings,
    effects
  })

  const localDigest = await digestFn({
    kind: 'connect',
    settings: input.settings,
    repoStatus: input.repoStatus,
    ...(backupFolderDigest !== null ? { backupFolder: backupFolderDigest } : {})
  })

  const plan: Plan = {
    schemaVersion: SCHEMA_VERSION,
    request: { kind: 'connect' },
    baseCommit: input.repoStatus?.headCommit ?? null,
    localDigest,
    workspacePublications: [],
    actions,
    conflicts,
    warnings
  }
  return { plan, digest: await digestFn(plan), effects }
}

function publicationSummary(pub: WorkspacePublication, blueprintChanged: boolean) {
  const change = blueprintChanged ? `Publish bot blueprint for "${pub.botSlug}"` : 'Add only the Menagerie project index'
  return `${change} to branch "${pub.branch}" targeting "${pub.baseRef}"`
}

async function buildSavePlan(
  input: PlanInput,
  request: Extract<PlanRequest, { kind: 'save' }>,
  digestFn: DigestFn
): Promise<PlanBuildResult> {
  const conflicts: { path: string; message: string }[] = []
  const warnings: string[] = []
  const actions: PlanAction[] = []
  const workspacePublications: WorkspacePublication[] = []
  const effects = emptyEffects()

  const sortedProjects = [...request.projects].sort((a, b) => compareStrings(a.slug, b.slug))
  const sortedBots = [...request.bots].sort((a, b) => compareStrings(a.slug, b.slug))
  const orcaReposById = new Map(input.orcaRepos.map((r) => [r.id, r]))
  const orcaBotsById = new Map(input.orcaBots.map((b) => [b.id, b]))

  if (input.repoStatus === null) {
    conflicts.push({ path: 'repo', message: 'Private repository is not connected.' })
  } else {
    if (input.repoStatus.dirty) {
      conflicts.push({
        path: 'repo',
        message: 'Private repository has uncommitted changes; clean or commit them first.'
      })
    }
    if (input.repoStatus.behind > 0) {
      conflicts.push({
        path: 'repo',
        message: 'Private repository is behind remote; pull before saving.'
      })
    }
    if (input.remoteConfig === null && input.repoStatus.headCommit !== null) {
      conflicts.push({
        path: 'repo',
        message:
          'Private repository has existing commits but its configuration could not be loaded; refusing to overwrite.'
      })
    }
  }

  const repoReady = conflicts.length === 0

  if (repoReady) {
    const baseConfig: PrivateConfig =
      input.remoteConfig !== null
        ? normalizePrivateConfig(input.remoteConfig)
        : {
            manifest: { schemaVersion: SCHEMA_VERSION, kind: 'menagerie' },
            projects: [],
            bots: []
          }

    const projectsBySlug = new Map(baseConfig.projects.map((p) => [p.slug, p]))
    const botsBySlug = new Map(baseConfig.bots.map((b) => [b.binding.slug, b]))

    for (const selection of sortedProjects) {
      const orcaRepo = orcaReposById.get(selection.orcaRepoId) ?? null
      if (orcaRepo === null) {
        conflicts.push({
          path: repoPaths.project(selection.slug),
          message: `Orca project "${selection.orcaRepoId}" was not found.`
        })
        continue
      }
      if (orcaRepo.kind !== 'git' || orcaRepo.remoteUrl === null) {
        conflicts.push({
          path: repoPaths.project(selection.slug),
          message: `Project "${orcaRepo.name}" is not a Git repository with a remote URL.`
        })
        continue
      }
      const parsedRemote = parseRemote(orcaRepo.remoteUrl)
      if (!parsedRemote.ok) {
        conflicts.push({
          path: repoPaths.project(selection.slug),
          message:
            parsedRemote.issues[0]?.message ?? 'Project remote URL is unsafe or contains credentials.'
        })
        continue
      }

      const existing = projectsBySlug.get(selection.slug) ?? null
      // Never silently repoint an existing project slug to a different repository.
      if (existing !== null && !remotesEqual(existing.repoUrl, orcaRepo.remoteUrl)) {
        conflicts.push({
          path: repoPaths.project(selection.slug),
          message: `Project slug "${selection.slug}" already points to a different Git remote; choose a new slug instead of repointing it.`
        })
        continue
      }

      const directory = existing?.directory ?? selection.slug

      // Preserve existing repoUrl when remotes are canonically equivalent (avoids SSH <-> HTTPS churn).
      const repoUrl = existing !== null ? existing.repoUrl : orcaRepo.remoteUrl

      const candidate: ProjectSpec = {
        schemaVersion: SCHEMA_VERSION,
        slug: selection.slug,
        name: orcaRepo.name,
        repoUrl,
        baseRef: existing?.baseRef ?? null,
        directory
      }
      const validated = parseProject(candidate)
      if (!validated.ok) {
        for (const issue of validated.issues) {
          conflicts.push({
            path: `${repoPaths.project(selection.slug)} (${issue.path})`,
            message: issue.message
          })
        }
        continue
      }
      projectsBySlug.set(selection.slug, validated.value)
    }

    for (const selection of sortedBots) {
      const orcaBot = orcaBotsById.get(selection.orcaBotId) ?? null
      if (orcaBot === null) {
        conflicts.push({
          path: repoPaths.botBinding(selection.slug),
          message: `Orca bot "${selection.orcaBotId}" was not found.`
        })
        continue
      }
      const localFilesRaw = input.localBotFiles[selection.orcaBotId] ?? null
      if (localFilesRaw === null) {
        conflicts.push({
          path: repoPaths.botBinding(selection.slug),
          message: `Local files for bot "${selection.slug}" could not be read.`
        })
        continue
      }
      const overwrite = selection.overwrite === true && selection.source.kind === 'private'
      const localFiles = normalizeLocalBotFiles(localFilesRaw)
      const effectiveBaseFiles = resolveEffectiveBaseBotFiles(input, selection.slug, orcaBot.id)
      const existingBot = botsBySlug.get(selection.slug) ?? null
      const wsSnapshot = input.workspaceSources[selection.slug] ?? null
      const sourceChanged =
        existingBot !== null && !sameBotSource(existingBot.binding.source, selection.source)
      const oldOwnerWsSnapshot =
        existingBot?.binding.source.kind === 'workspace'
          ? selection.source.kind === 'workspace' && sourceChanged
            ? (input.existingWorkspaceSources?.[selection.slug] ?? null)
            : (input.existingWorkspaceSources?.[selection.slug] ?? wsSnapshot)
          : null
      const localBotState = input.localState?.bots.find((b) => b.slug === selection.slug) ?? null
      const hasLiveOldId = localBotState !== null && orcaBotsById.has(localBotState.orcaBotId)

      // Resolve BotManifest. Never treat OrcaBot.choices === null as defaults or overwrite saved choices.
      let existingSavedManifest =
        existingBot?.blueprint?.manifest ??
        (existingBot?.binding.source.kind === 'workspace'
          ? (oldOwnerWsSnapshot?.blueprint?.manifest ?? null)
          : null)

      // Save slug collision guard: refuse to let an unrelated local bot take over an existing saved slug.
      if (existingBot !== null) {
        const isSameBot =
          (localBotState !== null && localBotState.orcaBotId === orcaBot.id) ||
          (!hasLiveOldId &&
            existingSavedManifest !== null &&
            existingSavedManifest.name.toLowerCase() === orcaBot.name.toLowerCase())
        if (!isSameBot && overwrite) {
          warnings.push(`Replacing saved bot "${selection.slug}" with "${orcaBot.name}" from this computer.`)
          existingSavedManifest = null
          if (!selection.manifest) {
            conflicts.push({
              path: repoPaths.botBinding(selection.slug),
              message: `Provide fresh settings to replace saved bot "${selection.slug}" with "${orcaBot.name}".`
            })
            continue
          }
        } else if (!isSameBot) {
          const ownerDetail = existingSavedManifest
            ? ` ("${existingSavedManifest.name}")`
            : ''
          conflicts.push({
            path: repoPaths.botBinding(selection.slug),
            message: `Slug "${selection.slug}" is already used by another saved bot${ownerDetail}. Pick a different short name for "${orcaBot.name}".`
          })
          continue
        }
      }

      // Also refuse overwriting an unrelated bot's blueprint already committed in the target project repo.
      if (
        selection.source.kind === 'workspace' &&
        wsSnapshot !== null &&
        wsSnapshot.blueprint !== null &&
        wsSnapshot.blueprint.manifest.name.toLowerCase() !== orcaBot.name.toLowerCase() &&
        !(
          existingBot !== null &&
          sameBotSource(existingBot.binding.source, selection.source) &&
          localBotState !== null &&
          localBotState.orcaBotId === orcaBot.id
        )
      ) {
        conflicts.push({
          path: selection.source.path,
          message: `Project blueprint "${selection.slug}" already belongs to another bot ("${wsSnapshot.blueprint.manifest.name}"). Pick a different short name for "${orcaBot.name}".`
        })
        continue
      }

      const existingManifest =
        existingSavedManifest ??
        (selection.source.kind === 'workspace' ? (wsSnapshot?.blueprint?.manifest ?? null) : null)
      const draft = selection.manifest
      let manifest: BotManifest | null = null
      if (draft !== null) {
        const resolvedPurpose = resolveBotPurpose({
          draftPurpose: draft.purpose,
          existingPurpose: existingManifest?.purpose ?? null,
          soulMarkdown: localFiles.soul,
          botName: draft.name || orcaBot.name
        })
        manifest = { ...draft, purpose: resolvedPurpose }
      } else {
        manifest = existingManifest
      }
      if (manifest === null) {
        conflicts.push({
          path: repoPaths.botBinding(selection.slug),
          message: `Bot manifest is required when saving "${selection.slug}" for the first time.`
        })
        continue
      }

      // Merge memory (always private repository only, never in shared bot blueprints).
      // When the bot does not yet exist in the private repo, use base = null so deletions are never inferred.
      const savedMemory = overwrite ? null : existingBot?.memory
      const memoryBase = savedMemory ? effectiveBaseFiles : null
      const memIndexMerge = mergeMemoryIndex({
        base: memoryBase?.memory.index ?? null,
        local: localFiles.memory.index,
        remote: savedMemory?.index ?? null
      })
      const memFilesMerge = mergePortableFiles({
        base: memoryBase?.memory.files ?? null,
        local: localFiles.memory.files,
        remote: savedMemory?.files ?? null
      })
      let botHasConflict = false
      for (const conflict of memFilesMerge.conflicts) {
        botHasConflict = true
        conflicts.push({
          path: `bots/${selection.slug}/${conflict.path}`,
          message: `Memory file "${conflict.path}" conflict (${conflict.reason}).`
        })
      }

      const mergedMemory: BotMemory = {
        index: memIndexMerge.merged,
        files: memFilesMerge.files
      }

      if (selection.source.kind === 'private') {
        const remoteBp = overwrite ? null : existingBot?.blueprint ?? null
        // Missing destination blueprint or changed source must never infer deletions from stale base.
        const blueprintBase = remoteBp === null || sourceChanged ? null : effectiveBaseFiles

        const soulMerge = overwrite ? { merged: localFiles.soul, conflict: null } : mergeTextFile({
          path: 'SOUL.md',
          base: blueprintBase?.soul ?? null,
          local: localFiles.soul,
          remote: remoteBp?.soul ?? null
        })
        if (soulMerge.conflict !== null) {
          botHasConflict = true
          conflicts.push({
            path: `${repoPaths.privateBlueprint(selection.slug)}/SOUL.md`,
            message: `SOUL.md changed on both local and remote (${soulMerge.conflict.reason}).`
          })
        }
        const skillsMerge = mergePortableFiles({
          base: blueprintBase?.skills ?? null,
          local: localFiles.skills,
          remote: remoteBp?.skills ?? null
        })
        for (const conflict of skillsMerge.conflicts) {
          botHasConflict = true
          conflicts.push({
            path: `${repoPaths.privateBlueprint(selection.slug)}/${conflict.path}`,
            message: `Skill file "${conflict.path}" conflict (${conflict.reason}).`
          })
        }

        if (botHasConflict) continue

        const candidateBlueprint = normalizeBlueprint({
          manifest,
          soul: soulMerge.merged ?? localFiles.soul,
          skills: skillsMerge.files
        })
        const validatedBlueprint = parseBlueprint(candidateBlueprint)
        if (!validatedBlueprint.ok) {
          for (const issue of validatedBlueprint.issues) {
            conflicts.push({
              path: `${repoPaths.privateBlueprint(selection.slug)} (${issue.path})`,
              message: issue.message
            })
          }
          continue
        }

        const nextBot: PrivateBot = {
          binding: {
            schemaVersion: SCHEMA_VERSION,
            slug: selection.slug,
            source: { kind: 'private' }
          },
          blueprint: validatedBlueprint.value,
          memory: mergedMemory
        }
        if (overwrite) {
          warnings.push(`Overwriting the backup of "${selection.slug}" with this computer’s files and memory.`)
        }
        botsBySlug.set(selection.slug, nextBot)
      } else {
        // Project-sourced bot: bot blueprint is published via PR to the project's repository,
        // never stored in the private repository.
        const targetProject = projectsBySlug.get(selection.source.projectSlug) ?? null
        if (targetProject === null) {
          conflicts.push({
            path: repoPaths.botBinding(selection.slug),
            message: `Project "${selection.source.projectSlug}" for this bot blueprint is not in the private config.`
          })
          continue
        }
        if (wsSnapshot === null) {
          conflicts.push({
            path: selection.source.path,
            message: `Project repository snapshot is required to plan bot blueprint publication for "${selection.slug}".`
          })
          continue
        }

        const remoteBp =
          wsSnapshot.blueprint === null ? null : normalizeBlueprint(wsSnapshot.blueprint)
        // Missing destination blueprint or changed source must never infer deletions from stale base.
        const blueprintBase = remoteBp === null || sourceChanged ? null : effectiveBaseFiles

        const soulMerge = mergeTextFile({
          path: 'SOUL.md',
          base: blueprintBase?.soul ?? null,
          local: localFiles.soul,
          remote: remoteBp?.soul ?? null
        })
        if (soulMerge.conflict !== null) {
          botHasConflict = true
          conflicts.push({
            path: `${selection.source.path}/SOUL.md`,
            message: `Bot blueprint SOUL.md changed on both local and remote (${soulMerge.conflict.reason}).`
          })
        }
        const skillsMerge = mergePortableFiles({
          base: blueprintBase?.skills ?? null,
          local: localFiles.skills,
          remote: remoteBp?.skills ?? null
        })
        for (const conflict of skillsMerge.conflicts) {
          botHasConflict = true
          conflicts.push({
            path: `${selection.source.path}/${conflict.path}`,
            message: `Bot blueprint skill "${conflict.path}" conflict (${conflict.reason}).`
          })
        }

        if (botHasConflict) continue

        const candidateBlueprint = normalizeBlueprint({
          manifest,
          soul: soulMerge.merged ?? localFiles.soul,
          skills: skillsMerge.files
        })
        const validatedBlueprint = parseBlueprint(candidateBlueprint)
        if (!validatedBlueprint.ok) {
          for (const issue of validatedBlueprint.issues) {
            conflicts.push({
              path: `${selection.source.path} (${issue.path})`,
              message: issue.message
            })
          }
          continue
        }

        // Update private repo binding + memory (blueprint is always null for workspace bots).
        const nextBot: PrivateBot = {
          binding: { schemaVersion: SCHEMA_VERSION, slug: selection.slug, source: selection.source },
          blueprint: null,
          memory: mergedMemory
        }
        botsBySlug.set(selection.slug, nextBot)

        const blueprintChanged =
          remoteBp === null || canonicalJson(remoteBp) !== canonicalJson(validatedBlueprint.value)

        if (blueprintChanged || wsSnapshot.projectManifestMissing) {
          const shortId =
            wsSnapshot.shortId ??
            shortIdFromDigest(
              await digestFn({
                botSlug: selection.slug,
                workspaceBaseRevision: wsSnapshot.workspaceBaseRevision,
                blueprint: validatedBlueprint.value
              })
            )
          const publication: WorkspacePublication = {
            botSlug: selection.slug,
            projectSlug: selection.source.projectSlug,
            repoUrl: targetProject.repoUrl,
            path: selection.source.path,
            baseRef: wsSnapshot.baseRef,
            workspaceBaseRevision: wsSnapshot.workspaceBaseRevision,
            branch: publicationBranch(selection.slug, shortId)
          }
          const validatedPub = parseWorkspacePublication(publication)
          if (!validatedPub.ok) {
            for (const issue of validatedPub.issues) {
              conflicts.push({
                path: `${selection.source.path} (${issue.path})`,
                message: issue.message
              })
            }
            continue
          }
          workspacePublications.push(validatedPub.value)
          effects.workspaceBlueprints.push({
            publication: validatedPub.value,
            blueprint: validatedBlueprint.value,
            pullRequestUrl: githubPullRequestUrl(targetProject.repoUrl, validatedPub.value.branch)
          })
          actions.push({
            id: `publish-workspace-blueprint:${selection.slug}`,
            kind: 'publish-workspace-blueprint',
            projectSlug: selection.source.projectSlug,
            botSlug: selection.slug,
            paths: [...(blueprintChanged ? [selection.source.path] : []), ...(wsSnapshot.projectManifestMissing ? [repoPaths.projectManifest] : [])],
            summary: publicationSummary(validatedPub.value, blueprintChanged),
            needsUser: false
          })
        }
      }
    }

    const nextPrivateConfig = normalizePrivateConfig({
      manifest: { schemaVersion: SCHEMA_VERSION, kind: 'menagerie' },
      projects: Array.from(projectsBySlug.values()),
      bots: Array.from(botsBySlug.values())
    })

    // An overwrite must not normalize unrelated bots' line endings or reorder their tools.
    if (input.remoteConfig && sortedBots.some(bot => bot.overwrite)) {
      const untouched = new Map(input.remoteConfig.bots.map(bot => [bot.binding.slug, bot]))
      for (const bot of sortedBots) untouched.delete(bot.slug)
      nextPrivateConfig.bots = nextPrivateConfig.bots.map(bot => untouched.get(bot.binding.slug) ?? bot)
    }
    const configValidation = parsePrivateConfig(nextPrivateConfig)
    if (!configValidation.ok) {
      for (const issue of configValidation.issues) {
        conflicts.push({ path: issue.path, message: issue.message })
      }
    }

    const changes = diffPrivateConfigPaths(input.privateManifestMissing ? null : input.remoteConfig, nextPrivateConfig)
    if (conflicts.length === 0 && changes.length > 0) {
      const changedPaths = sortStrings([...changes, ...(input.missingSupport ?? [])])
      effects.nextPrivateConfig = nextPrivateConfig
      effects.privateConfigChangedPaths = changedPaths
      actions.push({
        id: 'write-config',
        kind: 'write-config',
        projectSlug: null,
        botSlug: null,
        paths: changedPaths,
        summary: `Update ${changedPaths.length} file(s) in the private repository`,
        needsUser: false
      })
      actions.push({
        id: 'commit-and-push',
        kind: 'commit-and-push',
        projectSlug: null,
        botSlug: null,
        paths: changedPaths,
        summary: 'Commit and push private repository updates',
        needsUser: false
      })
    }
  }

  const backupFolderDigest = planBackupFolderUpdate({
    settings: input.settings,
    backupFolder: input.backupFolder,
    canMutate: repoReady && conflicts.length === 0,
    willPushNewCommit: effects.privateConfigChangedPaths.length > 0,
    canClone: input.repoStatus?.headCommit !== null && input.repoStatus !== null,
    actions,
    warnings,
    effects
  })

  // Keep workspacePublications deterministically sorted by botSlug.
  workspacePublications.sort((a, b) => compareStrings(a.botSlug, b.botSlug))
  effects.workspaceBlueprints.sort((a, b) =>
    compareStrings(a.publication.botSlug, b.publication.botSlug)
  )

  const localDigest = await digestFn({
    kind: 'save',
    settings: input.settings,
    repoStatus: input.repoStatus,
    localState: input.localState,
    projects: sortedProjects.map((p) => ({
      selection: p,
      orcaRepo: orcaReposById.get(p.orcaRepoId) ?? null
    })),
    bots: sortedBots.map((b) => ({
      selection: b,
      orcaBot: orcaBotsById.get(b.orcaBotId) ?? null,
      files: input.localBotFiles[b.orcaBotId] ?? null,
      baseFiles:
        input.baseBotFiles[b.slug] === undefined || input.baseBotFiles[b.slug] === null
          ? null
          : normalizeLocalBotFiles(input.baseBotFiles[b.slug]!),
      workspaceSource: normalizeWorkspaceSourceForDigest(input.workspaceSources[b.slug] ?? null),
      ...(input.existingWorkspaceSources && Object.hasOwn(input.existingWorkspaceSources, b.slug)
        ? {
            existingWorkspaceSource: normalizeWorkspaceSourceForDigest(
              input.existingWorkspaceSources[b.slug] ?? null
            )
          }
        : {})
    })),
    ...(backupFolderDigest !== null ? { backupFolder: backupFolderDigest } : {})
  })

  const plan: Plan = {
    schemaVersion: SCHEMA_VERSION,
    request: {
      kind: 'save',
      projects: sortedProjects,
      bots: sortedBots
    },
    baseCommit: input.repoStatus?.headCommit ?? null,
    localDigest,
    workspacePublications,
    actions,
    conflicts,
    warnings
  }
  return { plan, digest: await digestFn(plan), effects }
}

function canReuseBaseForImport(
  input: PlanInput,
  botSlug: string,
  matchedBot: OrcaBot,
  manifestName: string,
  importRepoUrl: string,
  importBaseRef: string
): boolean {
  const localBotState = input.localState?.bots.find((b) => b.slug === botSlug) ?? null
  if (localBotState === null || localBotState.orcaBotId !== matchedBot.id) {
    return false
  }
  const rawBaseManifest = input.baseBotManifests?.[botSlug] ?? null
  if (
    rawBaseManifest !== null &&
    rawBaseManifest.name.toLowerCase() !== manifestName.toLowerCase()
  ) {
    return false
  }
  const source = input.importBaseProvenance
  if (source) {
    return source.botSlug === botSlug && source.baseRef === importBaseRef &&
      remotesEqual(source.repoUrl, importRepoUrl)
  }
  // Private state alone proves nothing without an exact project blueprint binding.
  if (input.remoteConfig === null) {
    return false
  }
  const privateBot = input.remoteConfig.bots.find((b) => b.binding.slug === botSlug) ?? null
  if (privateBot === null || privateBot.binding.source.kind !== 'workspace') {
    return false
  }
  const projectSlug = privateBot.binding.source.projectSlug
  const project = input.remoteConfig.projects.find((p) => p.slug === projectSlug) ?? null
  if (project === null || !remotesEqual(project.repoUrl, importRepoUrl)) {
    return false
  }
  const knownBaseRef = project.baseRef ?? input.workspaceSources[botSlug]?.baseRef ?? null
  if (knownBaseRef !== importBaseRef) {
    return false
  }
  return true
}

async function planBotApply(params: {
  input: PlanInput
  botSlug: string
  blueprint: BotBlueprint
  remoteMemory: BotMemory | null
  projectSlugForAction: string | null
  offerMode: 'restore' | 'import'
  /** Replace the local files with the remote ones instead of merging. */
  overwrite?: boolean
  importRepoUrl?: string | null
  importBaseRef?: string | null
  digestFn: DigestFn
  actions: PlanAction[]
  conflicts: { path: string; message: string }[]
  effects: PlanEffects
}): Promise<{ matchedBotId: string | null; reusedBase: boolean }> {
  const {
    input,
    botSlug,
    blueprint,
    remoteMemory,
    projectSlugForAction,
    offerMode,
    overwrite = false,
    importRepoUrl = null,
    importBaseRef = null,
    digestFn,
    actions,
    conflicts,
    effects
  } = params
  const manifest = blueprint.manifest

  // For restore, locate existing Orca bot by LocalState id first, then unambiguous name.
  // For direct blueprint import, NEVER match via an unrelated private-repo LocalState slug;
  // match only by bot name so an unrelated private bot with the same slug is never hijacked.
  let existingBot: OrcaBot | null = null
  if (offerMode === 'restore') {
    const localBotState = input.localState?.bots.find((b) => b.slug === botSlug) ?? null
    existingBot =
      localBotState !== null
        ? (input.orcaBots.find((b) => b.id === localBotState.orcaBotId) ?? null)
        : null
  }

  if (existingBot === null) {
    const nameMatches = input.orcaBots.filter(
      (b) => b.name.toLowerCase() === manifest.name.toLowerCase()
    )
    if (nameMatches.length > 1) {
      conflicts.push({
        path: repoPaths.botBinding(botSlug),
        message: `Multiple local Orca bots are named "${manifest.name}"; cannot match "${botSlug}" unambiguously.`
      })
      return { matchedBotId: null, reusedBase: false }
    }
    existingBot = nameMatches[0] ?? null
  }

  // Guard sequential same-name imports across all saved scopes: refuse to overwrite a local bot
  // already linked to a different slug while keeping merge bases isolated per (repoUrl, baseRef).
  if (offerMode === 'import' && existingBot !== null) {
    const localOwners = (input.localState?.bots ?? [])
      .filter((row) => row.orcaBotId === existingBot.id)
      .map((row) => row.slug)
    const crossScopeOwners = input.knownBotOwners?.[existingBot.id] ?? []
    const otherOwnerSlug =
      [...localOwners, ...crossScopeOwners].find((slug) => slug !== botSlug) ?? null
    if (otherOwnerSlug !== null) {
      conflicts.push({
        path: repoPaths.botBinding(botSlug),
        message: `Local Orca bot "${existingBot.name}" is already linked to bot "${otherOwnerSlug}"; cannot also import bot "${botSlug}" onto it.`
      })
      return { matchedBotId: null, reusedBase: false }
    }
  }

  if (existingBot === null) {
    if (
      !checkAgentAndModelAvailability({
        availableAgents: input.availableAgents,
        botSlug,
        botName: manifest.name,
        requiredAgent: manifest.agent,
        requiredModel: manifest.model,
        conflicts
      })
    ) {
      return { matchedBotId: null, reusedBase: false }
    }
    // Missing bot: cannot be created silently; emit needsUser checklist via offer-bot.
    effects.botOffers.push({
      botSlug,
      name: manifest.name,
      purpose: manifest.purpose,
      agent: manifest.agent,
      model: manifest.model,
      effort: manifest.effort,
      codeWork: manifest.codeWork,
      questions: manifest.questions,
      tools: manifest.tools,
      hasMemory:
        remoteMemory !== null &&
        (remoteMemory.index !== null || remoteMemory.files.length > 0),
      skillCount: blueprint.skills.length
    })
    actions.push({
      id: `offer-bot:${botSlug}`,
      kind: 'offer-bot',
      projectSlug: projectSlugForAction,
      botSlug,
      paths: [],
      summary:
        offerMode === 'import'
          ? `Create bot "${manifest.name}" (${manifest.agent}) in Orca and accept the offer, then re-run import to copy the bot blueprint files`
          : `Create bot "${manifest.name}" (${manifest.agent}) in Orca and accept the offer, then re-run restore to sync files and memory`,
      needsUser: true
    })
    return { matchedBotId: null, reusedBase: false }
  }

  // Existing bot: local bot files must be readable before planning writes.
  const localFilesRaw = input.localBotFiles[existingBot.id] ?? null
  if (localFilesRaw === null) {
    conflicts.push({
      path: repoPaths.botBinding(botSlug),
      message: `Local files for bot "${botSlug}" could not be read.`
    })
    return { matchedBotId: existingBot.id, reusedBase: false }
  }
  const localFiles = normalizeLocalBotFiles(localFilesRaw)
  const allowBaseReuse =
    offerMode === 'restore' ||
    (importRepoUrl !== null &&
      importBaseRef !== null &&
      canReuseBaseForImport(
        input,
        botSlug,
        existingBot,
        manifest.name,
        importRepoUrl,
        importBaseRef
      ))
  // An overwrite treats the local files as already synced, so every remote difference wins.
  const baseFiles = overwrite
    ? localFiles
    : allowBaseReuse
      ? resolveEffectiveBaseBotFiles(input, botSlug, existingBot.id)
      : null

  // Exact raw digest matching `BotFileStore.write`'s `digestOf(read(...))` check.
  const expectedLocalDigest = await digestFn(localFilesRaw)

  // On fresh-machine restore/import (`base === null`), treat an empty/whitespace-only or Orca-generated
  // initial/purpose-only local SOUL.md as unmodified so remote fast-forwards cleanly.
  const effectiveLocalSoul =
    baseFiles === null &&
    localFiles.soul !== blueprint.soul &&
    isInitialBotSoul(localFiles.soul, { name: existingBot.name, purpose: manifest.purpose })
      ? null
      : localFiles.soul
  // Likewise, do not merge the note Orca puts in a new bot's MEMORY.md into the remote one.
  const starterMemory =
    baseFiles === null && remoteMemory !== null && remoteMemory.index !== null &&
    isStarterMemory(localFiles.memory.index)

  const soulMerge = mergeTextFile({
    path: 'SOUL.md',
    base: baseFiles?.soul ?? null,
    local: effectiveLocalSoul,
    remote: blueprint.soul
  })
  const skillsMerge = overwrite
    ? replacePortableFiles(localFiles.skills, blueprint.skills)
    : mergePortableFiles({
        base: baseFiles?.skills ?? null,
        local: localFiles.skills,
        remote: blueprint.skills
      })
  const memIndexMerge =
    remoteMemory === null
      ? null
      : mergeMemoryIndex({
          base: baseFiles?.memory.index ?? null,
          local: starterMemory ? null : localFiles.memory.index,
          remote: remoteMemory.index
        })
  const memIndexChanged =
    memIndexMerge !== null &&
    (starterMemory
      ? memIndexMerge.merged !== localFiles.memory.index
      : memIndexMerge.localChanged)
  const memFilesMerge =
    remoteMemory === null
      ? null
      : overwrite
        ? replacePortableFiles(localFiles.memory.files, remoteMemory.files)
        : mergePortableFiles({
            base: baseFiles?.memory.files ?? null,
            local: localFiles.memory.files,
            remote: remoteMemory.files
          })

  let botHasFileConflict = false
  if (soulMerge.conflict !== null) {
    botHasFileConflict = true
    conflicts.push({
      path: `bots/${botSlug}/SOUL.md`,
      message: `SOUL.md for "${botSlug}" changed on both local and remote (${soulMerge.conflict.reason}).`
    })
  }
  for (const conflict of skillsMerge.conflicts) {
    botHasFileConflict = true
    conflicts.push({
      path: `bots/${botSlug}/${conflict.path}`,
      message: `Skill "${conflict.path}" for "${botSlug}" conflict (${conflict.reason}).`
    })
  }
  if (memFilesMerge !== null) {
    for (const conflict of memFilesMerge.conflicts) {
      botHasFileConflict = true
      conflicts.push({
        path: `bots/${botSlug}/${conflict.path}`,
        message: `Memory file "${conflict.path}" for "${botSlug}" conflict (${conflict.reason}).`
      })
    }
  }

  const baseManifest = allowBaseReuse
    ? resolveEffectiveBaseBotManifest(input, botSlug, existingBot.id)
    : null

  // Launch settings (agent / model / effort).
  // `orca bot list` reports `agent` but not `model`/`effort`. When `agent` matches, skip
  // `model`/`effort` updates only if `baseBotManifests[slug]` (bound to the same Orca bot id
  // and same agent) proves they already match the desired manifest.
  let launchUpdate: OrcaBotLaunch | null = null
  if (existingBot.agent !== manifest.agent) {
    // Switching agent clears model and effort in Orca, so pass all three together.
    launchUpdate = {
      agent: manifest.agent,
      model: manifest.model,
      effort: manifest.effort
    }
  } else {
    const sameBaseAgent = baseManifest !== null && baseManifest.agent === manifest.agent
    const needsModel =
      manifest.model !== null && !(sameBaseAgent && baseManifest.model === manifest.model)
    const needsEffort =
      manifest.effort !== null && !(sameBaseAgent && baseManifest.effort === manifest.effort)
    if (needsModel || needsEffort) {
      launchUpdate = {
        agent: null,
        model: needsModel ? manifest.model : null,
        // Switching model can clear effort in Orca, so re-send desired effort alongside a new model.
        effort: needsEffort || needsModel ? manifest.effort : null
      }
    }
  }

  // Only enforce availableAgents on an existing bot when we actually need a setBotLaunch change.
  // File-only restores/imports onto a matching local agent must not be falsely blocked.
  if (launchUpdate !== null) {
    if (
      !checkAgentAndModelAvailability({
        availableAgents: input.availableAgents,
        botSlug,
        botName: manifest.name,
        requiredAgent: launchUpdate.agent ?? existingBot.agent,
        requiredModel: launchUpdate.model,
        conflicts
      })
    ) {
      return { matchedBotId: existingBot.id, reusedBase: allowBaseReuse }
    }
  }

  // Tools to add (case-insensitive name check).
  const existingToolsLower = new Set(
    (input.localBotTools[existingBot.id] ?? []).map((name) => name.toLowerCase())
  )
  const missingTools = manifest.tools.filter(
    (tool) => !existingToolsLower.has(tool.name.toLowerCase())
  )
  const toolsToAdd = missingTools.map((tool) => ({
    name: tool.name,
    target: tool.kind === 'url' ? tool.url : tool.command
  }))

  const forgetFacts =
    memIndexMerge === null ? [] : factsToForget(memIndexMerge.forgetFacts, memIndexMerge.merged)

  // Changed local files + forgetFacts.
  const changedLocalPaths: string[] = []
  if (!botHasFileConflict) {
    if (soulMerge.localChanged) changedLocalPaths.push('SOUL.md')
    for (const p of skillsMerge.localChangedPaths) changedLocalPaths.push(p)
    if (memIndexChanged || forgetFacts.length > 0) {
      changedLocalPaths.push('MEMORY.md')
    }
    if (memFilesMerge !== null) {
      for (const p of memFilesMerge.localChangedPaths) changedLocalPaths.push(p)
    }
  }
  const sortedChangedLocalPaths = sortStrings(Array.from(new Set(changedLocalPaths)))

  const filesToWrite =
    !botHasFileConflict && sortedChangedLocalPaths.length > 0
      ? {
          soul: soulMerge.localChanged ? (soulMerge.merged ?? '') : null,
          skills: skillsMerge.localChangedPaths.length > 0 ? skillsMerge.files : null,
          memory:
            memIndexMerge !== null &&
            memFilesMerge !== null &&
            (memIndexChanged ||
              forgetFacts.length > 0 ||
              memFilesMerge.localChangedPaths.length > 0)
              ? { index: memIndexMerge.merged, files: memFilesMerge.files }
              : null
        }
      : null

  const hasAnyBotChange =
    launchUpdate !== null ||
    toolsToAdd.length > 0 ||
    filesToWrite !== null ||
    forgetFacts.length > 0

  if (hasAnyBotChange) {
    effects.botUpdates.push({
      botSlug,
      orcaBotId: existingBot.id,
      botName: existingBot.name,
      launch: launchUpdate,
      toolsToAdd,
      filesToWrite,
      forgetFacts,
      changedLocalPaths: sortedChangedLocalPaths,
      expectedLocalDigest
    })
  }

  if (launchUpdate !== null) {
    actions.push({
      id: `configure-bot:${botSlug}`,
      kind: 'configure-bot',
      projectSlug: projectSlugForAction,
      botSlug,
      paths: [],
      summary: `Update settings for bot "${existingBot.name}"`,
      needsUser: false
    })
  }

  // Only the user can change these in Orca. Prefer observed drift, and avoid
  // repeating the checklist for an unchanged manifest when choices are hidden.
  const choices = existingBot.choices ?? baseManifest
  const steps: string[] = []
  if (manifest.codeWork !== null && choices?.codeWork !== manifest.codeWork) {
    steps.push(`turn ${manifest.codeWork === 'workers' ? 'on' : 'off'} "Use worker agents"`)
  }
  if (manifest.questions !== null && choices?.questions !== manifest.questions) {
    steps.push(`turn ${manifest.questions === 'needs-you' ? 'on' : 'off'} "Track tasks and questions"`)
  }
  if (steps.length) {
    actions.push({
      id: `work-choices:${botSlug}`,
      kind: 'configure-bot',
      projectSlug: projectSlugForAction,
      botSlug,
      paths: [],
      summary: `In Bot Settings for "${existingBot.name}", ${steps.join(' and ')}.`,
      needsUser: true
    })
  }

  for (const tool of missingTools) {
    const targetDetail =
      tool.kind === 'command' ? `command: ${tool.command}` : `url: ${tool.url}`
    actions.push({
      id: `add-bot-tool:${botSlug}:${tool.name.toLowerCase()}`,
      kind: 'add-bot-tool',
      projectSlug: projectSlugForAction,
      botSlug,
      paths: [],
      summary: `Add tool "${tool.name}" (${targetDetail}) to bot "${existingBot.name}"`,
      needsUser: false
    })
  }

  if (filesToWrite !== null) {
    const forgetNote =
      forgetFacts.length > 0
        ? ` (forgetting ${forgetFacts.length} removed memory fact(s))`
        : ''
    actions.push({
      id: `write-bot-files:${botSlug}`,
      kind: 'write-bot-files',
      projectSlug: projectSlugForAction,
      botSlug,
      paths: sortedChangedLocalPaths,
      summary: `Update ${sortedChangedLocalPaths.length} file(s) for bot "${existingBot.name}"${forgetNote}`,
      needsUser: false
    })
  }

  return { matchedBotId: existingBot.id, reusedBase: allowBaseReuse }
}

async function buildImportBlueprintPlan(
  input: PlanInput,
  request: Extract<PlanRequest, { kind: 'import-blueprint' }>,
  digestFn: DigestFn
): Promise<PlanBuildResult> {
  const projectBlueprint = input.projectBlueprint ?? null
  if (projectBlueprint === null) {
    throw new MenagerieError(
      'invalid_input',
      `Bot blueprint "${request.botSlug}" was not provided for import.`
    )
  }
  if (!remotesEqual(projectBlueprint.repoUrl, request.repoUrl)) {
    throw new MenagerieError(
      'invalid_input',
      'Bot blueprint repository URL does not match the import request.'
    )
  }
  if (projectBlueprint.baseRef !== request.baseRef) {
    throw new MenagerieError(
      'invalid_input',
      'Bot blueprint branch does not match the import request.'
    )
  }
  if (projectBlueprint.botSlug !== request.botSlug) {
    throw new MenagerieError(
      'invalid_input',
      'Bot blueprint slug does not match the import request.'
    )
  }

  const validatedBlueprint = parseBlueprint(projectBlueprint.blueprint)
  if (!validatedBlueprint.ok) {
    const detail = validatedBlueprint.issues[0]?.message ?? 'validation failed'
    throw new MenagerieError(
      'invalid_input',
      `Bot blueprint "${request.botSlug}" is invalid: ${detail}.`
    )
  }
  if (validatedBlueprint.value.manifest.slug !== request.botSlug) {
    throw new MenagerieError(
      'invalid_input',
      'Bot blueprint manifest slug does not match the requested bot slug.'
    )
  }

  const blueprint = normalizeBlueprint(validatedBlueprint.value)
  const manifest = blueprint.manifest
  const conflicts: { path: string; message: string }[] = []
  const warnings: string[] = []
  const actions: PlanAction[] = []
  const effects = emptyEffects()

  const blueprintFilePaths = sortStrings([
    'bot.json',
    'SOUL.md',
    ...blueprint.skills.map((file) => file.path)
  ])
  warnings.push(
    `This bot blueprint imports files from ${request.repoUrl} (${request.baseRef}): ${blueprintFilePaths.join(', ')}.`
  )
  if (manifest.tools.length > 0) {
    const toolDescriptions = manifest.tools.map((tool) =>
      tool.kind === 'command'
        ? `${tool.name} (command: ${tool.command})`
        : `${tool.name} (url: ${tool.url})`
    )
    warnings.push(
      `This bot blueprint configures MCP tool(s) from the project repository: ${toolDescriptions.join('; ')}.`
    )
  }
  warnings.push(
    'Bot memory (MEMORY.md and memory/) is never imported from a bot blueprint and stays local on this computer.'
  )

  const applyOutcome = await planBotApply({
    input,
    botSlug: request.botSlug,
    blueprint,
    remoteMemory: null,
    projectSlugForAction: null,
    offerMode: 'import',
    importRepoUrl: request.repoUrl,
    importBaseRef: request.baseRef,
    digestFn,
    actions,
    conflicts,
    effects
  })

  const effectiveBaseFiles =
    applyOutcome.reusedBase &&
    input.baseBotFiles[request.botSlug] !== undefined &&
    input.baseBotFiles[request.botSlug] !== null
      ? normalizeLocalBotFiles(input.baseBotFiles[request.botSlug]!)
      : null
  const effectiveBaseManifest =
    applyOutcome.reusedBase &&
    input.baseBotManifests?.[request.botSlug] !== undefined &&
    input.baseBotManifests?.[request.botSlug] !== null
      ? normalizeManifest(input.baseBotManifests[request.botSlug]!)
      : null

  const availableAgentsForDigest = relevantAvailableAgentsForDigest(
    input.availableAgents,
    effects,
    input.orcaBots
  )
  const localDigest = await digestFn({
    kind: 'import-blueprint',
    platform: input.platform,
    request,
    projectBlueprint: {
      repoUrl: projectBlueprint.repoUrl,
      baseRef: projectBlueprint.baseRef,
      botSlug: projectBlueprint.botSlug,
      revision: projectBlueprint.revision ?? null,
      blueprint
    },
    matchedBotId: applyOutcome.matchedBotId,
    orcaBots: [...input.orcaBots].sort((a, b) => compareStrings(a.id, b.id)),
    localBotFiles: Object.keys(input.localBotFiles)
      .sort(compareStrings)
      .map((id) => ({ id, files: input.localBotFiles[id] ?? null })),
    localBotTools: Object.keys(input.localBotTools)
      .sort(compareStrings)
      .map((id) => ({ id, tools: sortStrings(input.localBotTools[id] ?? []) })),
    baseBotFiles: effectiveBaseFiles,
    baseBotManifest: effectiveBaseManifest,
    ...(availableAgentsForDigest !== null ? { availableAgents: availableAgentsForDigest } : {})
  })

  const plan: Plan = {
    schemaVersion: SCHEMA_VERSION,
    request: {
      kind: 'import-blueprint',
      repoUrl: request.repoUrl,
      baseRef: request.baseRef,
      botSlug: request.botSlug
    },
    baseCommit: null,
    localDigest,
    workspacePublications: [],
    actions,
    conflicts,
    warnings
  }
  return { plan, digest: await digestFn(plan), effects }
}

async function buildPublishBlueprintPlan(
  input: PlanInput,
  request: Extract<PlanRequest, { kind: 'publish-blueprint' }>,
  digestFn: DigestFn
): Promise<PlanBuildResult> {
  const conflicts: { path: string; message: string }[] = []
  const warnings: string[] = []
  const actions: PlanAction[] = []
  const workspacePublications: WorkspacePublication[] = []
  const effects = emptyEffects()

  const blueprintPath = repoPaths.workspaceBlueprint(request.botSlug)
  const parsedRemote = parseRemote(request.projectRepoUrl)
  if (!parsedRemote.ok) {
    conflicts.push({
      path: blueprintPath,
      message:
        parsedRemote.issues[0]?.message ?? 'Project repository URL is unsafe or contains credentials.'
    })
  }

  const orcaBot = input.orcaBots.find((b) => b.id === request.bot.orcaBotId) ?? null
  if (orcaBot === null) {
    conflicts.push({
      path: blueprintPath,
      message: `Orca bot "${request.bot.orcaBotId}" was not found.`
    })
  }

  const localFilesRaw =
    orcaBot === null ? null : (input.localBotFiles[request.bot.orcaBotId] ?? null)
  if (orcaBot !== null && localFilesRaw === null) {
    conflicts.push({
      path: blueprintPath,
      message: `Local files for bot "${request.botSlug}" could not be read.`
    })
  }

  const wsSnapshot = input.workspaceSources[request.botSlug] ?? null
  if (wsSnapshot === null) {
    conflicts.push({
      path: blueprintPath,
      message: `Project repository snapshot is required to plan bot blueprint publication for "${request.botSlug}".`
    })
  } else if (wsSnapshot.baseRef !== request.baseRef) {
    conflicts.push({
      path: blueprintPath,
      message: `Project repository snapshot branch "${wsSnapshot.baseRef}" does not match requested base branch "${request.baseRef}".`
    })
  }

  let reusedBase = false
  if (conflicts.length === 0 && orcaBot !== null && localFilesRaw !== null && wsSnapshot !== null) {
    const localFiles = normalizeLocalBotFiles(localFilesRaw)
    const remoteBp =
      wsSnapshot.blueprint === null ? null : normalizeBlueprint(wsSnapshot.blueprint)

    if (remoteBp !== null) {
      if (remoteBp.manifest.name.toLowerCase() !== orcaBot.name.toLowerCase()) {
        conflicts.push({
          path: blueprintPath,
          message: `Project blueprint "${request.botSlug}" already belongs to another bot ("${remoteBp.manifest.name}"). Pick a different short name for "${orcaBot.name}".`
        })
      }
    }

    warnings.push(
      'Bot memory (MEMORY.md and memory/) is never included in a shared bot blueprint and stays local on this computer.'
    )

    if (conflicts.length === 0) {
      const draft = request.bot.manifest
      let manifest: BotManifest | null = null
      if (draft !== null) {
        const resolvedPurpose = resolveBotPurpose({
          draftPurpose: draft.purpose,
          existingPurpose: remoteBp?.manifest.purpose ?? null,
          soulMarkdown: localFiles.soul,
          botName: draft.name || orcaBot.name
        })
        // The panel cannot always know what the remote branch holds, so never reset its settings unasked.
        const settings = remoteBp === null || request.bot.replaceSettings ? draft : remoteBp.manifest
        manifest = { ...settings, purpose: resolvedPurpose }
      } else {
        manifest = remoteBp?.manifest ?? null
      }

      if (manifest === null) {
        conflicts.push({
          path: blueprintPath,
          message: `Bot manifest is required when publishing "${request.botSlug}" for the first time.`
        })
      } else {
        reusedBase =
          remoteBp !== null &&
          canReuseBaseForImport(
            input,
            request.botSlug,
            orcaBot,
            remoteBp.manifest.name,
            request.projectRepoUrl,
            request.baseRef
          )
        const blueprintBase = reusedBase
          ? resolveEffectiveBaseBotFiles(input, request.botSlug, orcaBot.id)
          : null

        const soulMerge = mergeTextFile({
          path: 'SOUL.md',
          base: blueprintBase?.soul ?? null,
          local: localFiles.soul,
          remote: remoteBp?.soul ?? null
        })
        if (soulMerge.conflict !== null) {
          conflicts.push({
            path: `${blueprintPath}/SOUL.md`,
            message: `Bot blueprint SOUL.md changed on both local and remote (${soulMerge.conflict.reason}).`
          })
        }

        const skillsMerge = mergePortableFiles({
          base: blueprintBase?.skills ?? null,
          local: localFiles.skills,
          remote: remoteBp?.skills ?? null
        })
        for (const conflict of skillsMerge.conflicts) {
          conflicts.push({
            path: `${blueprintPath}/${conflict.path}`,
            message: `Bot blueprint skill "${conflict.path}" conflict (${conflict.reason}).`
          })
        }

        if (conflicts.length === 0) {
          const candidateBlueprint = normalizeBlueprint({
            manifest,
            soul: soulMerge.merged ?? localFiles.soul,
            skills: skillsMerge.files
          })
          const validatedBlueprint = parseBlueprint(candidateBlueprint)
          if (!validatedBlueprint.ok) {
            for (const issue of validatedBlueprint.issues) {
              conflicts.push({
                path: `${blueprintPath} (${issue.path})`,
                message: issue.message
              })
            }
          } else {
            const blueprintChanged =
              remoteBp === null ||
              canonicalJson(remoteBp) !== canonicalJson(validatedBlueprint.value)

            if (remoteBp && blueprintChanged) {
              warnings.push(
                `A bot blueprint already exists at ${blueprintPath} on branch "${request.baseRef}". ${
                  request.bot.replaceSettings && request.bot.manifest !== null
                    ? 'Its saved settings and tools will be replaced.'
                    : 'Its saved settings and tools stay the same.'
                }`
              )
            }
            if (blueprintChanged || wsSnapshot.projectManifestMissing) {
              const projectSlug = deriveProjectSlugFromUrl(request.projectRepoUrl)
              const shortId =
                wsSnapshot.shortId ??
                shortIdFromDigest(
                  await digestFn({
                    botSlug: request.botSlug,
                    workspaceBaseRevision: wsSnapshot.workspaceBaseRevision,
                    blueprint: validatedBlueprint.value
                  })
                )
              const publication: WorkspacePublication = {
                botSlug: request.botSlug,
                projectSlug,
                repoUrl: request.projectRepoUrl,
                path: blueprintPath,
                baseRef: wsSnapshot.baseRef,
                workspaceBaseRevision: wsSnapshot.workspaceBaseRevision,
                branch: publicationBranch(request.botSlug, shortId)
              }
              const validatedPub = parseWorkspacePublication(publication)
              if (!validatedPub.ok) {
                for (const issue of validatedPub.issues) {
                  conflicts.push({
                    path: `${blueprintPath} (${issue.path})`,
                    message: issue.message
                  })
                }
              } else {
                workspacePublications.push(validatedPub.value)
                effects.workspaceBlueprints.push({
                  publication: validatedPub.value,
                  blueprint: validatedBlueprint.value,
                  pullRequestUrl: githubPullRequestUrl(
                    request.projectRepoUrl,
                    validatedPub.value.branch
                  )
                })
                actions.push({
                  id: `publish-workspace-blueprint:${request.botSlug}`,
                  kind: 'publish-workspace-blueprint',
                  projectSlug,
                  botSlug: request.botSlug,
                  paths: [...(blueprintChanged ? [blueprintPath] : []), ...(wsSnapshot.projectManifestMissing ? [repoPaths.projectManifest] : [])],
                  summary: publicationSummary(validatedPub.value, blueprintChanged),
                  needsUser: false
                })
              }
            }
          }
        }
      }
    }
  }

  const rawLocalFilesDigest = localFilesRaw === null ? null : await digestFn(localFilesRaw)
  const effectiveBaseFiles =
    reusedBase &&
    input.baseBotFiles[request.botSlug] !== undefined &&
    input.baseBotFiles[request.botSlug] !== null
      ? normalizeLocalBotFiles(input.baseBotFiles[request.botSlug]!)
      : null

  const localDigest = await digestFn({
    kind: 'publish-blueprint',
    request,
    orcaBot,
    rawLocalFilesDigest,
    baseFiles: effectiveBaseFiles,
    workspaceSource: normalizeWorkspaceSourceForDigest(wsSnapshot)
  })

  const plan: Plan = {
    schemaVersion: SCHEMA_VERSION,
    request: {
      kind: 'publish-blueprint',
      projectRepoUrl: request.projectRepoUrl,
      baseRef: request.baseRef,
      botSlug: request.botSlug,
      bot: request.bot
    },
    baseCommit: null,
    localDigest,
    workspacePublications,
    actions,
    conflicts,
    warnings
  }
  return { plan, digest: await digestFn(plan), effects }
}

async function buildRestorePlan(
  input: PlanInput,
  request: Extract<PlanRequest, { kind: 'restore' }>,
  digestFn: DigestFn
): Promise<PlanBuildResult> {
  const conflicts: { path: string; message: string }[] = []
  const warnings: string[] = []
  const actions: PlanAction[] = []
  const effects = emptyEffects()

  if (input.remoteConfig === null) {
    conflicts.push({
      path: 'repo',
      message: 'Private repository configuration is not available to restore from.'
    })
  }

  const remoteConfig =
    input.remoteConfig === null ? null : normalizePrivateConfig(input.remoteConfig)
  const sortedProjectSlugs = sortStrings(request.projectSlugs)
  const sortedBotSlugs = sortStrings(request.botSlugs)

  const resolvedProjectEntries: { project: ProjectSpec; targetPath: string }[] = []
  const inspectedFoldersForDigest: { slug: string; path: string; info: ExistingFolderInfo | null }[] =
    []

  // --- Restore Projects ---
  if (remoteConfig !== null) {
    const remoteProjectsBySlug = new Map(remoteConfig.projects.map((p) => [p.slug, p]))

    for (const slug of sortedProjectSlugs) {
      const project = remoteProjectsBySlug.get(slug) ?? null
      if (project === null) {
        conflicts.push({
          path: repoPaths.project(slug),
          message: `Project "${slug}" was not found in the private repository.`
        })
        continue
      }

      const resolved = resolveProjectPath({
        project,
        projectsRoot: request.cloneRoot ?? null,
        orcaRepos: input.orcaRepos,
        localState: input.localState,
        platform: input.platform,
        homeDir: input.homeDir
      })
      if (!resolved.ok) {
        for (const issue of resolved.issues) {
          conflicts.push({ path: repoPaths.project(slug), message: issue.message })
        }
        continue
      }
      resolvedProjectEntries.push({ project, targetPath: resolved.value.path })
    }

    // Detect case-folded path collisions and nested overlaps across resolved project targets.
    const collisions = findPathCollisions(
      resolvedProjectEntries.map((entry) => ({ key: entry.project.slug, path: entry.targetPath })),
      input.platform,
      input.homeDir
    )
    const collidedSlugs = new Set<string>()
    for (const collision of collisions) {
      collidedSlugs.add(collision.key)
      conflicts.push({
        path: collision.path,
        message:
          collision.reason === 'duplicate'
            ? `Project "${collision.key}" collides with "${collision.collidesWith}" at the same folder.`
            : `Project "${collision.key}" is nested inside "${collision.collidesWith}".`
      })
    }

    for (const { project, targetPath } of resolvedProjectEntries) {
      if (collidedSlugs.has(project.slug)) continue

      const folder = lookupFolderInfo(
        input.existingFolders,
        targetPath,
        project.slug,
        input.platform,
        input.homeDir
      )
      inspectedFoldersForDigest.push({ slug: project.slug, path: targetPath, info: folder })

      // Fail closed if the local target folder was not inspected.
      if (folder === null) {
        conflicts.push({
          path: targetPath,
          message: `Local folder for "${project.slug}" at ${targetPath} was not inspected; refusing to clone without checking existing contents.`
        })
        continue
      }

      const stateEntry = input.localState?.projects.find((p) => p.slug === project.slug) ?? null
      const registeredRepo =
        (stateEntry !== null
          ? (input.orcaRepos.find((r) => r.id === stateEntry.orcaRepoId) ?? null)
          : null) ??
        input.orcaRepos.find((r) => pathsEqual(r.path, targetPath, input.platform, input.homeDir)) ??
        null

      if (registeredRepo !== null) {
        if (
          registeredRepo.remoteUrl !== null &&
          !remotesEqual(registeredRepo.remoteUrl, project.repoUrl)
        ) {
          conflicts.push({
            path: targetPath,
            message: `Registered Orca project for "${project.slug}" points to a different Git remote.`
          })
          continue
        }
        if (!pathsEqual(registeredRepo.path, targetPath, input.platform, input.homeDir)) {
          conflicts.push({
            path: targetPath,
            message: `Registered Orca project "${project.slug}" is at ${registeredRepo.path}, which differs from target folder ${targetPath}.`
          })
          continue
        }
      }

      if (folder.exists && !folder.isEmpty) {
        // Folder already exists with contents: verify Git remote strictly before adopting!
        if (!folder.isGitRepo || folder.remoteUrl === null) {
          conflicts.push({
            path: targetPath,
            message: `Existing non-empty folder for "${project.slug}" is not a Git repository matching the expected remote.`
          })
          continue
        }
        if (!remotesEqual(folder.remoteUrl, project.repoUrl)) {
          conflicts.push({
            path: targetPath,
            message: `Existing folder for "${project.slug}" points to a different Git remote; refusing to overwrite or adopt.`
          })
          continue
        }

        if (registeredRepo !== null) {
          // Already cloned with verified remote and registered at targetPath in Orca -> idempotent.
          continue
        }

        // Existing folder has verified matching remote; only register in Orca.
        effects.projectRegistrations.push({
          slug: project.slug,
          targetPath,
          baseRef: project.baseRef
        })
        actions.push({
          id: `register-project:${project.slug}`,
          kind: 'register-project',
          projectSlug: project.slug,
          botSlug: null,
          paths: [targetPath],
          summary: `Register existing project "${project.name}" at ${targetPath} in Orca`,
          needsUser: false
        })
      } else {
        // Folder does not exist (or is empty).
        effects.projectClones.push({
          slug: project.slug,
          repoUrl: project.repoUrl,
          targetPath,
          baseRef: project.baseRef
        })
        actions.push({
          id: `clone-project:${project.slug}`,
          kind: 'clone-project',
          projectSlug: project.slug,
          botSlug: null,
          paths: [targetPath],
          summary: `Clone "${project.name}" into ${targetPath}`,
          needsUser: false
        })

        if (registeredRepo === null) {
          effects.projectRegistrations.push({
            slug: project.slug,
            targetPath,
            baseRef: project.baseRef
          })
          actions.push({
            id: `register-project:${project.slug}`,
            kind: 'register-project',
            projectSlug: project.slug,
            botSlug: null,
            paths: [targetPath],
            summary: `Register "${project.name}" in Orca`,
            needsUser: false
          })
        }
      }
    }

    // --- Restore Bots ---
    const remoteBotsBySlug = new Map(remoteConfig.bots.map((b) => [b.binding.slug, b]))
    type ResolvedRestoreBot = {
      botSlug: string
      privateBot: PrivateBot
      blueprint: BotBlueprint
      projectSlugForAction: string | null
      targetBot: OrcaBot | null
    }
    const resolvedBots: ResolvedRestoreBot[] = []

    for (const botSlug of sortedBotSlugs) {
      const privateBot = remoteBotsBySlug.get(botSlug) ?? null
      if (privateBot === null) {
        conflicts.push({
          path: repoPaths.botBinding(botSlug),
          message: `Bot "${botSlug}" was not found in the private repository.`
        })
        continue
      }

      const blueprintRaw =
        privateBot.binding.source.kind === 'private'
          ? privateBot.blueprint
          : (input.workspaceSources[botSlug]?.blueprint ?? null)

      if (blueprintRaw === null) {
        const bpPath =
          privateBot.binding.source.kind === 'workspace'
            ? privateBot.binding.source.path
            : repoPaths.privateBlueprint(botSlug)
        conflicts.push({
          path: bpPath,
          message: `Bot blueprint for "${botSlug}" was not found.`
        })
        continue
      }

      const blueprint = normalizeBlueprint(blueprintRaw)
      const projectSlugForAction =
        privateBot.binding.source.kind === 'workspace'
          ? privateBot.binding.source.projectSlug
          : null

      const localBotState = input.localState?.bots.find((b) => b.slug === botSlug) ?? null
      const matchedById =
        localBotState !== null
          ? (input.orcaBots.find((b) => b.id === localBotState.orcaBotId) ?? null)
          : null
      let targetBot: OrcaBot | null = matchedById
      if (targetBot === null) {
        const nameMatches = input.orcaBots.filter(
          (b) => b.name.toLowerCase() === blueprint.manifest.name.toLowerCase()
        )
        if (nameMatches.length > 1) {
          conflicts.push({
            path: repoPaths.botBinding(botSlug),
            message: `Multiple local Orca bots are named "${blueprint.manifest.name}"; cannot match "${botSlug}" unambiguously.`
          })
          continue
        }
        const single = nameMatches[0] ?? null
        if (single !== null) {
          const otherOwner =
            input.localState?.bots.find(
              (row) =>
                row.orcaBotId === single.id &&
                row.slug !== botSlug &&
                remoteBotsBySlug.has(row.slug)
            ) ?? null
          if (otherOwner !== null) {
            conflicts.push({
              path: repoPaths.botBinding(botSlug),
              message: `Local Orca bot "${single.name}" is already linked to saved bot "${otherOwner.slug}"; cannot also restore "${botSlug}" onto it.`
            })
            continue
          }
        }
        targetBot = single
      }

      resolvedBots.push({
        botSlug,
        privateBot,
        blueprint,
        projectSlugForAction,
        targetBot
      })
    }

    // Guard against multiple saved bots colliding on the same local Orca bot or duplicate display name.
    const byTargetBotId = new Map<string, ResolvedRestoreBot[]>()
    const offeredByName = new Map<string, ResolvedRestoreBot[]>()
    for (const entry of resolvedBots) {
      if (entry.targetBot !== null) {
        const group = byTargetBotId.get(entry.targetBot.id) ?? []
        group.push(entry)
        byTargetBotId.set(entry.targetBot.id, group)
      } else {
        const key = entry.blueprint.manifest.name.toLowerCase()
        const group = offeredByName.get(key) ?? []
        group.push(entry)
        offeredByName.set(key, group)
      }
    }

    const collidedBotSlugs = new Set<string>()
    for (const group of byTargetBotId.values()) {
      if (group.length <= 1) continue
      const slugList = group.map((entry) => `"${entry.botSlug}"`).join(', ')
      const targetName = group[0]!.targetBot!.name
      for (const entry of group) {
        collidedBotSlugs.add(entry.botSlug)
        conflicts.push({
          path: repoPaths.botBinding(entry.botSlug),
          message: `Saved bots ${slugList} all match the same local Orca bot "${targetName}". Rename one of them before restoring.`
        })
      }
    }
    for (const group of offeredByName.values()) {
      if (group.length <= 1) continue
      const slugList = group.map((entry) => `"${entry.botSlug}"`).join(', ')
      const displayName = group[0]!.blueprint.manifest.name
      for (const entry of group) {
        collidedBotSlugs.add(entry.botSlug)
        conflicts.push({
          path: repoPaths.botBinding(entry.botSlug),
          message: `Saved bots ${slugList} share the same display name "${displayName}". Rename one of them before restoring.`
        })
      }
    }

    for (const entry of resolvedBots) {
      if (collidedBotSlugs.has(entry.botSlug)) continue
      if (request.overwrite && entry.targetBot !== null) {
        warnings.push(
          `Replacing this computer’s files and memory for "${entry.botSlug}" with the backup copy. Files it replaces are backed up on this computer first.`
        )
      }
      await planBotApply({
        input,
        botSlug: entry.botSlug,
        blueprint: entry.blueprint,
        remoteMemory: entry.privateBot.memory,
        projectSlugForAction: entry.projectSlugForAction,
        offerMode: 'restore',
        overwrite: request.overwrite,
        digestFn,
        actions,
        conflicts,
        effects
      })
    }
  }

  const backupFolderDigest = planBackupFolderUpdate({
    settings: input.settings,
    backupFolder: input.backupFolder,
    canMutate: remoteConfig !== null,
    willPushNewCommit: false,
    canClone: input.repoStatus === null || input.repoStatus.headCommit !== null,
    actions,
    warnings,
    effects
  })

  const availableAgentsForDigest = relevantAvailableAgentsForDigest(
    input.availableAgents,
    effects,
    input.orcaBots
  )
  const localDigest = await digestFn({
    kind: 'restore',
    platform: input.platform,
    settings: input.settings,
    localState: input.localState,
    folders: inspectedFoldersForDigest,
    orcaRepos: [...input.orcaRepos].sort((a, b) => compareStrings(a.id, b.id)),
    orcaBots: [...input.orcaBots].sort((a, b) => compareStrings(a.id, b.id)),
    localBotFiles: Object.keys(input.localBotFiles)
      .sort(compareStrings)
      .map((id) => ({ id, files: input.localBotFiles[id] ?? null })),
    localBotTools: Object.keys(input.localBotTools)
      .sort(compareStrings)
      .map((id) => ({ id, tools: sortStrings(input.localBotTools[id] ?? []) })),
    workspaceSources: sortedBotSlugs.map((botSlug) => ({
      botSlug,
      source: normalizeWorkspaceSourceForDigest(input.workspaceSources[botSlug] ?? null)
    })),
    baseBotFiles: sortedBotSlugs.map((botSlug) => ({
      botSlug,
      files:
        input.baseBotFiles[botSlug] === undefined || input.baseBotFiles[botSlug] === null
          ? null
          : normalizeLocalBotFiles(input.baseBotFiles[botSlug]!)
    })),
    baseBotManifests: sortedBotSlugs.map((botSlug) => {
      const raw = input.baseBotManifests?.[botSlug] ?? null
      return {
        botSlug,
        manifest: raw === null ? null : normalizeManifest(raw)
      }
    }),
    ...(availableAgentsForDigest !== null ? { availableAgents: availableAgentsForDigest } : {}),
    ...(backupFolderDigest !== null ? { backupFolder: backupFolderDigest } : {})
  })

  const plan: Plan = {
    schemaVersion: SCHEMA_VERSION,
    request: {
      kind: 'restore',
      cloneRoot: request.cloneRoot ?? null,
      projectSlugs: sortedProjectSlugs,
      botSlugs: sortedBotSlugs,
      ...(request.overwrite ? { overwrite: true } : {})
    },
    baseCommit: input.repoStatus?.headCommit ?? null,
    localDigest,
    workspacePublications: [],
    actions,
    conflicts,
    warnings
  }
  return { plan, digest: await digestFn(plan), effects }
}

/**
 * Builds a deterministic dry-run `Plan` (with canonical SHA-256 digest and structured execution
 * effects) for `connect`, `save`, `restore`, `import-blueprint`, or `publish-blueprint`. Never mutates local files or repositories.
 */
export async function createPlan(input: PlanInput): Promise<PlanBuildResult> {
  const digestFn = input.digestFn ?? digestOf
  const validatedRequest = parsePlanRequest(input.request)
  if (!validatedRequest.ok) {
    const conflicts = validatedRequest.issues.map((issue) => ({
      path: issue.path,
      message: issue.message
    }))
    const localDigest = await digestFn({ invalidRequest: true, conflicts })
    const plan: Plan = {
      schemaVersion: SCHEMA_VERSION,
      request: input.request,
      baseCommit: input.repoStatus?.headCommit ?? null,
      localDigest,
      workspacePublications: [],
      actions: [],
      conflicts,
      warnings: []
    }
    return { plan, digest: await digestFn(plan), effects: emptyEffects() }
  }

  const request = validatedRequest.value
  switch (request.kind) {
    case 'connect':
      return buildConnectPlan(input, digestFn)
    case 'save':
      return buildSavePlan(input, request, digestFn)
    case 'import-blueprint':
      return buildImportBlueprintPlan(input, request, digestFn)
    case 'publish-blueprint':
      return buildPublishBlueprintPlan(input, request, digestFn)
    case 'restore':
      return buildRestorePlan(input, request, digestFn)
  }
}
