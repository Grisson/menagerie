// Pure cross-OS path resolution and containment enforcement for Linux, macOS, and Windows.
// Runs on both Node and Bun: no `orca` or `node:*` imports here.
import { MenagerieError } from './model.ts'
import type { LocalState, ProjectSpec, ValidationIssue, ValidationResult } from './model.ts'
import type { OrcaRepo } from './ports.ts'
import { parseRemote, remotesEqual } from './remotes.ts'

export type Platform = 'linux' | 'darwin' | 'win32'

export type ResolvedProjectPath = {
  slug: string
  path: string
  source: 'override' | 'projectsRoot'
}

export type PathCollision = {
  key: string
  collidesWith: string
  path: string
  reason: 'duplicate' | 'nested'
}

type ParsedAbsolutePath = {
  /** Normalized root prefix, e.g. `/`, `C:\`, or `\\server\share`. */
  root: string
  /** Comparison key for the root (lowercased for drive/UNC). */
  rootKey: string
  /** Path segments after the root. */
  segments: string[]
  /** Full normalized path with native OS separators. */
  normalized: string
}

const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i
const CONTROL_OR_SURROGATE = /[\p{Cc}\p{Surrogate}\0]/u
const PORTABLE_FORBIDDEN = /[\p{Cc}\p{Surrogate}\\:*?"<>|]/u
const WINDOWS_SEGMENT_FORBIDDEN = /[\p{Cc}\p{Surrogate}:*?"<>|]/u
const GIT_DIR_SEGMENT = /^(?:\.git|git~\d+)$/i

function fail<T>(path: string, message: string): ValidationResult<T> {
  return { ok: false, issues: [{ path, message }] }
}

export function pathSeparator(platform: Platform): '/' | '\\' {
  return platform === 'win32' ? '\\' : '/'
}

export function isCaseInsensitivePlatform(platform: Platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

export function isWindowsReservedName(segment: string): boolean {
  return RESERVED_WINDOWS_NAME.test(segment)
}

/**
 * Validates a portable project `directory` / cloneDir relative path (always `/`-separated)
 * so it is safe and non-escaping on Linux, macOS, and Windows.
 */
export function validateRelativeDir(relativeDir: string): ValidationResult<string[]> {
  if (typeof relativeDir !== 'string' || relativeDir === '' || relativeDir.length > 512) {
    return fail('$', 'must be a relative path of 1 to 512 characters')
  }
  if (PORTABLE_FORBIDDEN.test(relativeDir)) {
    return fail('$', 'contains characters not allowed in paths')
  }
  if (relativeDir !== relativeDir.normalize('NFC')) {
    return fail('$', 'must use composed (NFC) Unicode')
  }
  if (relativeDir.startsWith('/') || relativeDir.endsWith('/')) {
    return fail('$', 'must be relative without leading or trailing slashes')
  }
  const segments = relativeDir.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return fail('$', 'must not contain empty, "." or ".." path segments')
    }
    if (/[. ]$/.test(segment)) {
      return fail('$', 'has a segment ending in a dot or space')
    }
    if (RESERVED_WINDOWS_NAME.test(segment)) {
      return fail('$', 'has a segment that is a reserved file name on Windows')
    }
    if (GIT_DIR_SEGMENT.test(segment)) {
      return fail('$', 'must not touch a .git folder')
    }
  }
  return { ok: true, value: segments }
}

/**
 * Expands a leading `~` or `~/` (and `~\` on Windows) using the supplied `homeDir`.
 */
export function expandHomePath(
  rawPath: string,
  platform: Platform,
  homeDir: string | null
): ValidationResult<string> {
  if (typeof rawPath !== 'string' || rawPath === '') {
    return fail('$', 'must not be empty')
  }
  const isTilde =
    rawPath === '~' ||
    rawPath.startsWith('~/') ||
    (platform === 'win32' && rawPath.startsWith('~\\'))
  if (!isTilde) return { ok: true, value: rawPath }
  if (homeDir === null || homeDir === '') {
    return fail('$', 'home directory is required to expand "~"')
  }
  const normalizedHome = parseAbsolutePath(homeDir, platform)
  if (!normalizedHome.ok) {
    return fail('$', 'home directory is not a valid absolute path for this platform')
  }
  if (rawPath === '~') return { ok: true, value: normalizedHome.value.normalized }
  const sep = pathSeparator(platform)
  const remainder = rawPath.slice(2)
  const base = normalizedHome.value.normalized
  const joined = base.endsWith(sep) ? `${base}${remainder}` : `${base}${sep}${remainder}`
  return { ok: true, value: joined }
}

function parseAbsolutePath(
  rawPath: string,
  platform: Platform
): ValidationResult<ParsedAbsolutePath> {
  if (typeof rawPath !== 'string' || rawPath === '') {
    return fail('$', 'must be an absolute path')
  }
  if (CONTROL_OR_SURROGATE.test(rawPath)) {
    return fail('$', 'contains invalid control characters')
  }

  if (platform === 'win32') {
    if (/^(?:\\\\|\/\/)[?.](?:[\\/]|$)/.test(rawPath)) {
      return fail('$', 'must not use Windows device path prefixes')
    }

    let root: string
    let rootKey: string
    let rest: string

    const driveMatch = /^([A-Za-z]):([\\/])(.*)$/.exec(rawPath)
    if (driveMatch) {
      const drive = driveMatch[1]!.toUpperCase()
      root = `${drive}:\\`
      rootKey = `${drive.toLowerCase()}:`
      rest = driveMatch[3]!
    } else {
      const uncMatch = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/.exec(rawPath)
      if (!uncMatch) {
        return fail('$', 'must be an absolute Windows drive or UNC path')
      }
      const server = uncMatch[1]!
      const share = uncMatch[2]!
      if (
        server === '.' ||
        server === '..' ||
        share === '.' ||
        share === '..' ||
        WINDOWS_SEGMENT_FORBIDDEN.test(server) ||
        WINDOWS_SEGMENT_FORBIDDEN.test(share)
      ) {
        return fail('$', 'has an invalid UNC server or share name')
      }
      root = `\\\\${server}\\${share}`
      rootKey = `//${server.toLowerCase()}/${share.toLowerCase()}`
      rest = uncMatch[3] ?? ''
    }

    const rawSegments = rest.split(/[\\/]+/).filter((part) => part !== '')
    for (const segment of rawSegments) {
      if (segment === '.' || segment === '..') {
        return fail('$', 'must not contain "." or ".." traversal segments')
      }
      if (WINDOWS_SEGMENT_FORBIDDEN.test(segment)) {
        return fail('$', 'contains characters not allowed on Windows')
      }
      if (/[. ]$/.test(segment)) {
        return fail('$', 'has a segment ending in a dot or space')
      }
      if (RESERVED_WINDOWS_NAME.test(segment)) {
        return fail('$', 'has a segment that is a reserved file name on Windows')
      }
    }

    const normalized =
      rawSegments.length === 0
        ? root
        : root.endsWith('\\')
          ? `${root}${rawSegments.join('\\')}`
          : `${root}\\${rawSegments.join('\\')}`

    return {
      ok: true,
      value: { root, rootKey, segments: rawSegments, normalized }
    }
  }

  // POSIX (linux / darwin)
  if (!rawPath.startsWith('/')) {
    return fail('$', 'must be an absolute POSIX path starting with "/"')
  }
  if (rawPath.includes('\\')) {
    return fail('$', 'must not contain backslashes on POSIX paths')
  }
  const rawSegments = rawPath.split('/').filter((part) => part !== '')
  for (const segment of rawSegments) {
    if (segment === '.' || segment === '..') {
      return fail('$', 'must not contain "." or ".." traversal segments')
    }
  }
  const normalized = rawSegments.length === 0 ? '/' : `/${rawSegments.join('/')}`
  return {
    ok: true,
    value: { root: '/', rootKey: '/', segments: rawSegments, normalized }
  }
}

/**
 * Normalizes and validates an absolute path for `platform` (optionally expanding leading `~`).
 */
export function normalizeAbsolutePath(
  rawPath: string,
  platform: Platform,
  homeDir: string | null = null
): ValidationResult<string> {
  const expanded = expandHomePath(rawPath, platform, homeDir)
  if (!expanded.ok) return expanded
  const parsed = parseAbsolutePath(expanded.value, platform)
  return parsed.ok ? { ok: true, value: parsed.value.normalized } : parsed
}

function compareSegments(a: string, b: string, caseInsensitive: boolean): boolean {
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * Returns true if two paths refer to the same normalized location on `platform`.
 */
export function pathsEqual(
  a: string,
  b: string,
  platform: Platform,
  homeDir: string | null = null
): boolean {
  const expA = expandHomePath(a, platform, homeDir)
  const expB = expandHomePath(b, platform, homeDir)
  if (!expA.ok || !expB.ok) return false
  const parsedA = parseAbsolutePath(expA.value, platform)
  const parsedB = parseAbsolutePath(expB.value, platform)
  if (!parsedA.ok || !parsedB.ok) return false
  if (parsedA.value.rootKey !== parsedB.value.rootKey) return false
  if (parsedA.value.segments.length !== parsedB.value.segments.length) return false
  const ci = isCaseInsensitivePlatform(platform)
  return parsedA.value.segments.every((seg, i) => compareSegments(seg, parsedB.value.segments[i]!, ci))
}

/**
 * Returns true if `candidatePath` is contained within `rootPath` on `platform`.
 * Uses segment-boundary comparison so `/src-other/a` is never treated as inside `/src`.
 */
export function isContainedWithin(
  candidatePath: string,
  rootPath: string,
  platform: Platform,
  options: { allowEqual?: boolean; homeDir?: string | null } = {}
): boolean {
  const homeDir = options.homeDir ?? null
  const allowEqual = options.allowEqual ?? false
  const expCandidate = expandHomePath(candidatePath, platform, homeDir)
  const expRoot = expandHomePath(rootPath, platform, homeDir)
  if (!expCandidate.ok || !expRoot.ok) return false
  const parsedCandidate = parseAbsolutePath(expCandidate.value, platform)
  const parsedRoot = parseAbsolutePath(expRoot.value, platform)
  if (!parsedCandidate.ok || !parsedRoot.ok) return false
  if (parsedCandidate.value.rootKey !== parsedRoot.value.rootKey) return false

  const rootSegs = parsedRoot.value.segments
  const candSegs = parsedCandidate.value.segments
  if (allowEqual ? candSegs.length < rootSegs.length : candSegs.length <= rootSegs.length) {
    return false
  }
  const ci = isCaseInsensitivePlatform(platform)
  return rootSegs.every((seg, i) => compareSegments(seg, candSegs[i]!, ci))
}

/**
 * If `targetPath` is strictly inside `rootPath`, returns the relative `/`-separated directory path.
 * Returns `null` when outside `rootPath` or when either path is invalid.
 */
export function relativePathWithin(
  rootPath: string,
  targetPath: string,
  platform: Platform,
  homeDir: string | null = null
): string | null {
  if (!isContainedWithin(targetPath, rootPath, platform, { allowEqual: false, homeDir })) {
    return null
  }
  const expRoot = expandHomePath(rootPath, platform, homeDir)
  const expTarget = expandHomePath(targetPath, platform, homeDir)
  if (!expRoot.ok || !expTarget.ok) return null
  const parsedRoot = parseAbsolutePath(expRoot.value, platform)
  const parsedTarget = parseAbsolutePath(expTarget.value, platform)
  if (!parsedRoot.ok || !parsedTarget.ok) return null
  return parsedTarget.value.segments.slice(parsedRoot.value.segments.length).join('/')
}

/**
 * Resolves `projectsRoot + relativeDir` with the native separator for `platform`,
 * enforcing strict containment under `projectsRoot` and cross-OS path safety.
 */
export function resolveWithinRoot(
  projectsRoot: string,
  relativeDir: string,
  platform: Platform,
  homeDir: string | null = null
): ValidationResult<string> {
  const expandedRoot = expandHomePath(projectsRoot, platform, homeDir)
  if (!expandedRoot.ok) {
    return { ok: false, issues: expandedRoot.issues.map((i) => ({ path: '$.projectsRoot', message: i.message })) }
  }
  const parsedRoot = parseAbsolutePath(expandedRoot.value, platform)
  if (!parsedRoot.ok) {
    return { ok: false, issues: parsedRoot.issues.map((i) => ({ path: '$.projectsRoot', message: i.message })) }
  }
  const validatedRel = validateRelativeDir(relativeDir)
  if (!validatedRel.ok) {
    return { ok: false, issues: validatedRel.issues.map((i) => ({ path: '$.directory', message: i.message })) }
  }
  const sep = pathSeparator(platform)
  const base = parsedRoot.value.normalized
  const joined = `${base.endsWith(sep) ? base : `${base}${sep}`}${validatedRel.value.join(sep)}`
  const normalizedJoined = parseAbsolutePath(joined, platform)
  if (!normalizedJoined.ok) {
    return {
      ok: false,
      issues: normalizedJoined.issues.map((i) => ({ path: '$.directory', message: i.message }))
    }
  }
  if (!isContainedWithin(normalizedJoined.value.normalized, parsedRoot.value.normalized, platform)) {
    return fail('$.directory', 'resolves outside projectsRoot')
  }
  return { ok: true, value: normalizedJoined.value.normalized }
}

/**
 * Prefers a still-registered saved path, then a unique Orca remote match, before falling back to
 * `projectsRoot + project.directory` with native OS separators and containment enforcement.
 */
export function resolveProjectPath(input: {
  project: Pick<ProjectSpec, 'slug' | 'directory'> & Partial<Pick<ProjectSpec, 'repoUrl'>>
  orcaRepos?: readonly OrcaRepo[]
  projectsRoot: string | null
  localState: LocalState | null
  platform: Platform
  homeDir?: string | null
  requireOverrideContainment?: boolean
}): ValidationResult<ResolvedProjectPath> {
  const homeDir = input.homeDir ?? null
  const saved = input.localState?.projects.find(entry => entry.slug === input.project.slug &&
    (!input.orcaRepos || input.orcaRepos.some(repo => repo.id === entry.orcaRepoId)))
  const { repoUrl } = input.project
  const matches = !saved && repoUrl
    ? input.orcaRepos?.filter(repo => repo.remoteUrl && remotesEqual(repo.remoteUrl, repoUrl)) ?? []
    : []
  if (matches.length > 1) return fail('$.project', 'Multiple Orca projects match this repository.')
  const override = saved ?? matches[0]
  if (override) {
    const normalized = normalizeAbsolutePath(override.path, input.platform, homeDir)
    if (!normalized.ok) {
      return {
        ok: false,
        issues: normalized.issues.map((issue) => ({
          path: `$.localState.projects.${input.project.slug}`,
          message: issue.message
        }))
      }
    }
    if (input.requireOverrideContainment && input.projectsRoot !== null) {
      if (!isContainedWithin(normalized.value, input.projectsRoot, input.platform, { homeDir })) {
        return fail(
          `$.localState.projects.${input.project.slug}`,
          'override path resolves outside projectsRoot'
        )
      }
    }
    return {
      ok: true,
      value: { slug: input.project.slug, path: normalized.value, source: 'override' }
    }
  }

  if (input.projectsRoot === null || input.projectsRoot === '') {
    return fail('$.cloneRoot', 'Choose a folder on the Restore screen to clone missing projects.')
  }
  const resolved = resolveWithinRoot(
    input.projectsRoot,
    input.project.directory,
    input.platform,
    homeDir
  )
  if (!resolved.ok) return resolved
  return {
    ok: true,
    value: { slug: input.project.slug, path: resolved.value, source: 'projectsRoot' }
  }
}

/**
 * Produces a case-folded comparison key (`<rootKey>/<lower-segments>`) for detecting
 * case-insensitive path collisions and nesting overlaps across all platforms.
 */
export function foldPathKey(
  rawPath: string,
  platform: Platform,
  homeDir: string | null = null
): string | null {
  const expanded = expandHomePath(rawPath, platform, homeDir)
  if (!expanded.ok) return null
  const parsed = parseAbsolutePath(expanded.value, platform)
  if (!parsed.ok) return null
  const joined = parsed.value.segments.map((seg) => seg.toLowerCase()).join('/')
  return parsed.value.rootKey === '/'
    ? `/${joined}`
    : joined === ''
      ? parsed.value.rootKey
      : `${parsed.value.rootKey}/${joined}`
}

/**
 * Detects duplicate and nested path collisions using case-folded comparison across all platforms
 * (e.g., `/dev/Teapot` vs `/dev/teapot`, or `C:\dev\teapot` vs `C:\dev\teapot\sub`).
 */
export function findPathCollisions(
  entries: readonly { key: string; path: string }[],
  platform: Platform,
  homeDir: string | null = null
): PathCollision[] {
  const parsedEntries: { key: string; path: string; rootKey: string; foldedSegments: string[] }[] = []
  for (const entry of entries) {
    const expanded = expandHomePath(entry.path, platform, homeDir)
    if (!expanded.ok) continue
    const parsed = parseAbsolutePath(expanded.value, platform)
    if (!parsed.ok) continue
    parsedEntries.push({
      key: entry.key,
      path: parsed.value.normalized,
      rootKey: parsed.value.rootKey,
      foldedSegments: parsed.value.segments.map((seg) => seg.toLowerCase())
    })
  }

  const collisions: PathCollision[] = []
  for (let i = 0; i < parsedEntries.length; i++) {
    const a = parsedEntries[i]!
    for (let j = 0; j < parsedEntries.length; j++) {
      if (i === j) continue
      const b = parsedEntries[j]!
      if (a.rootKey !== b.rootKey) continue
      const same =
        a.foldedSegments.length === b.foldedSegments.length &&
        a.foldedSegments.every((seg, idx) => seg === b.foldedSegments[idx])
      if (same) {
        if (i > j) {
          collisions.push({
            key: a.key,
            collidesWith: b.key,
            path: a.path,
            reason: 'duplicate'
          })
        }
        continue
      }
      const aInsideB =
        a.foldedSegments.length > b.foldedSegments.length &&
        b.foldedSegments.every((seg, idx) => seg === a.foldedSegments[idx])
      if (aInsideB) {
        collisions.push({
          key: a.key,
          collidesWith: b.key,
          path: a.path,
          reason: 'nested'
        })
      }
    }
  }
  return collisions
}

/**
 * Resolves a batch of projects and reports both per-project path errors and any case-folded
 * path collisions between them.
 */
export function resolveProjectPaths(input: {
  projects: readonly Pick<ProjectSpec, 'slug' | 'directory'>[]
  projectsRoot: string | null
  localState: LocalState | null
  platform: Platform
  homeDir?: string | null
  requireOverrideContainment?: boolean
}): ValidationResult<ResolvedProjectPath[]> {
  const issues: ValidationIssue[] = []
  const resolved: ResolvedProjectPath[] = []

  for (const project of input.projects) {
    const result = resolveProjectPath({
      project,
      projectsRoot: input.projectsRoot,
      localState: input.localState,
      platform: input.platform,
      homeDir: input.homeDir ?? null,
      requireOverrideContainment: input.requireOverrideContainment ?? false
    })
    if (!result.ok) {
      for (const issue of result.issues) {
        issues.push({ path: `$.projects.${project.slug}`, message: issue.message })
      }
    } else {
      resolved.push(result.value)
    }
  }

  const collisions = findPathCollisions(
    resolved.map((entry) => ({ key: entry.slug, path: entry.path })),
    input.platform,
    input.homeDir ?? null
  )
  for (const collision of collisions) {
    issues.push({
      path: `$.projects.${collision.key}`,
      message:
        collision.reason === 'duplicate'
          ? `collides with project "${collision.collidesWith}" at the same folder`
          : `is nested inside project "${collision.collidesWith}"`
    })
  }

  return issues.length === 0 ? { ok: true, value: resolved } : { ok: false, issues }
}

function inferPlatformFromPaths(paths: readonly (string | null | undefined)[]): Platform {
  for (const raw of paths) {
    if (typeof raw === 'string' && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(raw)) {
      return 'win32'
    }
  }
  return 'linux'
}

/**
 * Resolves the visible backup folder path (`<backupParentDir>/<repoName>`) from the configured
 * parent folder and private repository URL, rejecting unsafe repository folder names, traversal,
 * and reserved Windows names.
 */
export function resolvePrivateRepoPath(
  backupParentDir: string,
  privateRepoUrl: string,
  platform?: Platform,
  homeDir: string | null = null
): string {
  const effectivePlatform = platform ?? inferPlatformFromPaths([backupParentDir, homeDir])
  const parsedRemote = parseRemote(privateRepoUrl)
  if (!parsedRemote.ok) {
    throw new MenagerieError(
      'invalid_input',
      parsedRemote.issues[0]?.message ?? 'Private repository URL is invalid.'
    )
  }

  const repoName = parsedRemote.value.segments[parsedRemote.value.segments.length - 1] ?? ''
  const validatedName = validateRelativeDir(repoName)
  if (!validatedName.ok || validatedName.value.length !== 1) {
    throw new MenagerieError(
      'invalid_input',
      `Repository folder name derived from the private repository URL is not safe: ${validatedName.ok ? 'must be a single folder name' : validatedName.issues[0]?.message ?? 'invalid name'}.`
    )
  }

  const resolved = resolveWithinRoot(backupParentDir, repoName, effectivePlatform, homeDir)
  if (!resolved.ok) {
    throw new MenagerieError(
      'invalid_input',
      resolved.issues[0]?.message ?? 'Backup folder location is not a valid folder path.'
    )
  }
  return resolved.value
}

export type BackupFolderCollisionInput = {
  targetPath: string
  projectsRoot?: string | null
  projectPaths?: readonly string[]
  appDataDir?: string | null
  platform?: Platform
  homeDir?: string | null
}

export type BackupFolderCollisionResult = { ok: true } | { ok: false; reason: string }

/**
 * Checks whether the visible backup folder target collides with `projectsRoot` itself,
 * any known project checkout path, or Menagerie's own hidden data folder (`appDataDir`).
 * Sharing `projectsRoot` as the parent folder for a sibling backup repo is allowed unless it
 * equals or overlaps a known project checkout, `projectsRoot` itself, or `appDataDir`.
 */
export function checkBackupFolderCollision(
  input: BackupFolderCollisionInput
): BackupFolderCollisionResult {
  const homeDir = input.homeDir ?? null
  const effectivePlatform =
    input.platform ??
    inferPlatformFromPaths([
      input.targetPath,
      input.projectsRoot,
      input.appDataDir,
      homeDir,
      ...(input.projectPaths ?? [])
    ])

  const normalizedTarget = normalizeAbsolutePath(input.targetPath, effectivePlatform, homeDir)
  if (!normalizedTarget.ok) {
    return {
      ok: false,
      reason: `Backup folder path is invalid: ${normalizedTarget.issues[0]?.message ?? 'must be a valid absolute path'}.`
    }
  }
  const target = normalizedTarget.value

  if (input.projectsRoot !== undefined && input.projectsRoot !== null && input.projectsRoot !== '') {
    const normalizedProjectsRoot = normalizeAbsolutePath(
      input.projectsRoot,
      effectivePlatform,
      homeDir
    )
    if (!normalizedProjectsRoot.ok) {
      return {
        ok: false,
        reason: `Projects folder path is invalid: ${normalizedProjectsRoot.issues[0]?.message ?? 'must be a valid absolute path'}.`
      }
    }
    if (pathsEqual(target, normalizedProjectsRoot.value, effectivePlatform, homeDir)) {
      return {
        ok: false,
        reason: `The backup folder (${target}) cannot be the same folder as your Projects folder.`
      }
    }
    if (
      isContainedWithin(normalizedProjectsRoot.value, target, effectivePlatform, { homeDir })
    ) {
      return {
        ok: false,
        reason: `The backup folder (${target}) cannot contain your Projects folder (${normalizedProjectsRoot.value}).`
      }
    }
  }

  if (input.appDataDir !== undefined && input.appDataDir !== null && input.appDataDir !== '') {
    const normalizedAppData = normalizeAbsolutePath(input.appDataDir, effectivePlatform, homeDir)
    if (!normalizedAppData.ok) {
      return {
        ok: false,
        reason: `Menagerie's data folder path is invalid: ${normalizedAppData.issues[0]?.message ?? 'must be a valid absolute path'}.`
      }
    }
    if (
      pathsEqual(target, normalizedAppData.value, effectivePlatform, homeDir) ||
      isContainedWithin(target, normalizedAppData.value, effectivePlatform, { homeDir }) ||
      isContainedWithin(normalizedAppData.value, target, effectivePlatform, { homeDir })
    ) {
      return {
        ok: false,
        reason: `The backup folder (${target}) cannot be inside or overlap Menagerie's own data folder.`
      }
    }
  }

  for (const rawProjectPath of input.projectPaths ?? []) {
    if (!rawProjectPath) continue
    const normalizedProject = normalizeAbsolutePath(rawProjectPath, effectivePlatform, homeDir)
    if (!normalizedProject.ok) {
      return {
        ok: false,
        reason: `A project folder path is invalid: ${normalizedProject.issues[0]?.message ?? 'must be a valid absolute path'}.`
      }
    }
    const projectPath = normalizedProject.value
    if (pathsEqual(target, projectPath, effectivePlatform, homeDir)) {
      return {
        ok: false,
        reason: `The backup folder (${target}) is already used by a project checkout.`
      }
    }
    if (isContainedWithin(target, projectPath, effectivePlatform, { homeDir })) {
      return {
        ok: false,
        reason: `The backup folder (${target}) cannot be inside an existing project folder (${projectPath}).`
      }
    }
    if (isContainedWithin(projectPath, target, effectivePlatform, { homeDir })) {
      return {
        ok: false,
        reason: `The backup folder (${target}) cannot contain an existing project folder (${projectPath}).`
      }
    }
  }

  return { ok: true }
}
