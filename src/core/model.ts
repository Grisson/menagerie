// Versioned v1 data types, their runtime validators, and the canonical JSON writer.
// Runs on both Node and Bun: no `orca` or `node:*` imports here. Absent values are always `null`,
// never `undefined`, because Orca rejects worker replies that contain `undefined`.

export const SCHEMA_VERSION = 1

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

// --- Errors and results -------------------------------------------------------------------------

const ERROR_CODES = [
  'invalid_input',
  'invalid_config',
  'not_configured',
  'not_found',
  'repo_public',
  'repo_visibility_unknown',
  'git_failed',
  'orca_cli_missing',
  'orca_cli_failed',
  'conflict',
  'plan_stale',
  'job_running',
  'cancelled',
  'timeout',
  'interrupted',
  'io_failed',
  'internal'
] as const
export type ErrorCode = (typeof ERROR_CODES)[number]

export type ErrorInfo = {
  code: ErrorCode
  /** Safe to show the user: never includes credentials. */
  message: string
  retryable: boolean
}

/** What ports reject with. */
export class MenagerieError extends Error {
  readonly code: ErrorCode
  readonly retryable: boolean

  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message)
    this.name = 'MenagerieError'
    this.code = code
    this.retryable = retryable
  }

  toInfo(): ErrorInfo {
    return { code: this.code, message: this.message, retryable: this.retryable }
  }
}

/** `path` locates the value, e.g. `$.tools[0].url`. Messages never quote the rejected value. */
export type ValidationIssue = { path: string; message: string }
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ValidationIssue[] }

// --- Private repository and workspace blueprint documents ---------------------------------------

/** `menagerie.json`: marks a repository as Menagerie's. Contents are found by listing folders. */
export type MenagerieManifest = { schemaVersion: 1; kind: 'menagerie' }

/** `projects/<slug>.json` */
export type ProjectSpec = {
  schemaVersion: 1
  slug: string
  name: string
  repoUrl: string
  /** Default base ref for new worktrees; null keeps Orca's default. */
  baseRef: string | null
  /** Where to clone, relative to the folder chosen during restore. Always uses `/`. */
  directory: string
}

export type BotSource =
  | { kind: 'private' }
  /** `path` is the blueprint folder inside the project's repository. */
  | { kind: 'workspace'; projectSlug: string; path: string }

/** `bots/<slug>/binding.json`: the single owner of the bot's blueprint. */
export type BotBinding = { schemaVersion: 1; slug: string; source: BotSource }

/** An MCP server. Never carries credentials: the user signs in again on each computer. */
export type BotTool =
  | { kind: 'url'; name: string; url: string }
  | { kind: 'command'; name: string; command: string }

/**
 * Menagerie's portable `bot.json`. This is NOT Orca's internal `~/.orca/bots/<folder>/bot.json`.
 * `null` choices mean Orca's default.
 */
export type BotManifest = {
  schemaVersion: 1
  slug: string
  name: string
  purpose: string
  agent: string
  model: string | null
  effort: string | null
  codeWork: 'self' | 'workers' | null
  questions: 'chat' | 'needs-you' | null
  tools: BotTool[]
}

export type BotManifestDraft = Omit<BotManifest, 'purpose'> & { purpose: string | null }

export type PortableFile = {
  /** Relative to the owning folder, always with `/`. */
  path: string
  encoding: 'utf8' | 'base64'
  content: string
  executable: boolean
}

/** Shareable part of a bot. Deliberately has no memory: memory only ever goes to the private repo. */
export type BotBlueprint = {
  manifest: BotManifest
  /** `SOUL.md` */
  soul: string
  /** Paths start with `skills/`. */
  skills: PortableFile[]
}

export type BotMemory = {
  /** `MEMORY.md`, or null when the bot has none. */
  index: string | null
  /** Paths start with `memory/`. */
  files: PortableFile[]
}

export type PrivateBot = {
  binding: BotBinding
  /** Present exactly when `binding.source.kind` is `private`. */
  blueprint: BotBlueprint | null
  memory: BotMemory
}

/** Everything the private repository holds. */
export type PrivateConfig = {
  manifest: MenagerieManifest
  projects: ProjectSpec[]
  bots: PrivateBot[]
}

/** Repository-relative locations. Slugs must already be validated. */
export const repoPaths = {
  manifest: 'menagerie.json',
  projectManifest: '.menagerie/menagerie.json',
  project: (slug: string) => `projects/${slug}.json`,
  botBinding: (slug: string) => `bots/${slug}/binding.json`,
  /** Holds `bot.json`, `SOUL.md` and `skills/`. */
  privateBlueprint: (slug: string) => `bots/${slug}/blueprint`,
  botMemoryIndex: (slug: string) => `bots/${slug}/MEMORY.md`,
  botMemoryDir: (slug: string) => `bots/${slug}/memory`,
  /** Inside a project's repository; same contents as `privateBlueprint`. */
  workspaceBlueprint: (slug: string) => `.menagerie/bots/${slug}`
} as const

// --- Settings, visibility, plans and jobs -------------------------------------------------------

export type MenagerieSettings = {
  privateRepoUrl: string | null
  /** Absolute, or starting with `~/`; the worker expands it. */
  backupParentDir: string | null
  /** Absolute, or starting with `~/`; null means find it automatically. */
  orcaCliPath: string | null
}

export type RepoVisibilityResult = {
  /**
   * - `public`: an anonymous read succeeded, so refuse the repository.
   * - `auth_required`: an anonymous read was asked for credentials, so it is private or missing.
   * - `unknown`: network, DNS or tool error. Never treat this as private.
   */
  visibility: 'public' | 'auth_required' | 'unknown'
  detail: string | null
  /** Milliseconds since the epoch. */
  checkedAt: number
}

export type OperationKind = PlanRequest['kind']

export type SaveProjectSelection = { orcaRepoId: string; slug: string }
export type SaveBotSelection = {
  orcaBotId: string
  slug: string
  source: BotSource
  /** New portable settings, or null to keep those already saved. */
  manifest: BotManifestDraft | null
  /** Replace this private backup's files and memory with the local copy instead of merging. */
  overwrite?: boolean
}
export type PublishBlueprintBot = {
  orcaBotId: string
  /** Settings for a blueprint the project does not have yet. A typed purpose also updates an existing one. */
  manifest: BotManifestDraft | null
  /** True only when the user chose to replace the settings and tools the project already shares. */
  replaceSettings: boolean
}
export type PlanRequest =
  | { kind: 'connect' }
  | { kind: 'save'; projects: SaveProjectSelection[]; bots: SaveBotSelection[] }
  | {
      kind: 'restore'
      projectSlugs: string[]
      botSlugs: string[]
      cloneRoot?: string | null
      /** Replace one bot's local files and memory with the backup copy. Needs `job.runForBot`. */
      overwrite?: boolean
    }
  | { kind: 'import-blueprint'; repoUrl: string; baseRef: string; botSlug: string }
  | {
      kind: 'publish-blueprint'
      projectRepoUrl: string
      baseRef: string
      botSlug: string
      bot: PublishBlueprintBot
    }

export type PlanActionKind =
  | 'connect-repo'
  | 'update-backup-folder'
  | 'write-config'
  | 'publish-workspace-blueprint'
  | 'commit-and-push'
  | 'clone-project'
  | 'register-project'
  | 'offer-bot'
  | 'configure-bot'
  | 'write-bot-files'
  | 'add-bot-tool'

export type PlanAction = {
  id: string
  kind: PlanActionKind
  projectSlug: string | null
  botSlug: string | null
  /** Files or folders the action writes, for display. */
  paths: string[]
  summary: string
  /** The user must act in Orca before this finishes, e.g. accept a new bot. */
  needsUser: boolean
}

/**
 * One bot blueprint to publish as a pull request on a project's repository. Work happens only in a
 * clone Menagerie manages, never in the user's checkout.
 */
export type WorkspacePublication = {
  botSlug: string
  projectSlug: string
  repoUrl: string
  /** Blueprint folder inside the repository: the bot's `BotSource.path`. */
  path: string
  /** Remote branch the pull request targets, without a remote name such as `origin/`. */
  baseRef: string
  /** Commit `baseRef` pointed to when planned. Publishing is refused once it has moved. */
  workspaceBaseRevision: string
  /** New branch to push: see `publicationBranch`. */
  branch: string
}

export type WorkspacePublicationResult = {
  branch: string
  commit: string
  /** null when the branch was pushed but no pull request could be opened. */
  prUrl: string | null
}

/** `shortId` is 6 to 12 lowercase letters or digits, new for each plan. */
export function publicationBranch(botSlug: string, shortId: string): string {
  return `menagerie/${botSlug}-${shortId}`
}

/** What the user approves. `planDigest(plan)` identifies the approved contents. */
export type Plan = {
  schemaVersion: 1
  request: PlanRequest
  /** Private repository commit the plan was made from; null before the first commit. */
  baseCommit: string | null
  /** Digest of the local files and Orca state the plan was made from. */
  localDigest: string
  /** Part of the digest, so approval covers each repository, base revision and branch. */
  workspacePublications: WorkspacePublication[]
  actions: PlanAction[]
  /** Anything here blocks the plan from running. */
  conflicts: { path: string; message: string }[]
  warnings: string[]
}

/** Orca stops idle workers after about 331 s, so a running job must beat well within that. */
export const JOB_HEARTBEAT_INTERVAL_MS = 30_000

export type JobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export type JobProgress = {
  completed: number
  /** null while unknown. */
  total: number | null
  message: string
}
export type JobOutcome = {
  /** Bot name for single-bot jobs; null for bulk or connection jobs. */
  subject: string | null
  /** Blocking conflicts (never raw secrets). */
  problems: { path: string; message: string }[]
  warnings: string[]
  /** Manual follow-up steps (`needsUser` actions). */
  steps: { botSlug: string | null; summary: string }[]
  /** Concise summaries of applied actions. */
  changes: string[]
}
/** Times are milliseconds since the epoch. */
export type JobRecord = {
  schemaVersion: 1
  id: string
  kind: OperationKind
  status: JobStatus
  /** The worker process that owns the job; another id with a stale heartbeat means orphaned. */
  workerInstanceId: string
  startedAt: number
  heartbeatAt: number
  /** null exactly while running. */
  finishedAt: number | null
  /** The child process to clean up after a crash; always null once finished. */
  childPid: number | null
  progress: JobProgress | null
  /** Set for `failed` and `interrupted`; null while running and on success. */
  error: ErrorInfo | null
  planDigest: string | null
  /** Pull requests published so far, kept even if the job later fails. */
  publications: (WorkspacePublicationResult & { botSlug: string })[]
  /** Structured result summary; null while running or for v0.3.0 records. */
  outcome?: JobOutcome | null
}

/** Per-computer state kept in plugin storage; never committed. */
export type LocalState = {
  schemaVersion: 1
  /** Private repository commit last saved or restored here. */
  lastSyncedCommit: string | null
  lastSyncedAt: number | null
  projects: { slug: string; orcaRepoId: string; path: string }[]
  bots: {
    slug: string
    orcaBotId: string
    /** Digest of the bot's files when last saved or restored, to detect changes on both sides. */
    syncedDigest: string | null
  }[]
}

// --- Canonical JSON -----------------------------------------------------------------------------

/**
 * Deterministic JSON: keys sorted by UTF-16 code unit, two-space indent, `\n` line ends and a final
 * newline. Throws a TypeError naming the path of anything JSON cannot hold exactly.
 */
export function canonicalJson(value: unknown): string {
  return `${write(value, '$', '', [])}\n`
}

function write(value: unknown, path: string, indent: string, ancestors: object[]): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path}: number is not finite`)
    return JSON.stringify(value)
  }
  if (typeof value !== 'object') throw new TypeError(`${path}: ${typeof value} is not JSON`)
  if (ancestors.includes(value)) throw new TypeError(`${path}: circular reference`)
  const nested = [...ancestors, value]
  const inner = `${indent}  `
  if (Array.isArray(value)) {
    // Array.from visits holes, which then fail as undefined.
    const items = Array.from(value, (item, i) => write(item, `${path}[${i}]`, inner, nested))
    return items.length === 0 ? '[]' : `[\n${inner}${items.join(`,\n${inner}`)}\n${indent}]`
  }
  if (!isPlainObject(value)) throw new TypeError(`${path}: not a plain object`)
  const members = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}: ${write(value[key], `${path}.${key}`, inner, nested)}`)
  return members.length === 0 ? '{}' : `{\n${inner}${members.join(`,\n${inner}`)}\n${indent}}`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  // The second test accepts plain objects from another realm.
  return prototype === null || Object.getPrototypeOf(prototype) === null
}

/** `sha256:<hex>` of the value's canonical JSON. */
export async function digestOf(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

export function planDigest(plan: Plan): Promise<string> {
  return digestOf(plan)
}

// --- Validator building blocks ------------------------------------------------------------------

/** Reports problems into `issues`; the returned value is only used when there are none. */
type Check<T> = (value: unknown, path: string, issues: ValidationIssue[]) => T
/** Returns what is wrong with the text, or null. */
type TextRule = (text: string) => string | null

function fail(issues: ValidationIssue[], path: string, message: string): never {
  issues.push({ path, message })
  // Callers never read the value once an issue exists.
  return null as never
}

function object<T extends object>(
  shape: { [K in keyof T]-?: Check<T[K]> },
  rule?: (value: T) => { key: string; message: string } | null,
  optional?: keyof T
): Check<T> {
  const entries = Object.entries(shape) as [string, Check<unknown>][]
  return (value, path, issues) => {
    if (!isPlainObject(value)) return fail(issues, path, 'must be an object')
    const before = issues.length
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(shape, key)) fail(issues, `${path}.${key}`, 'is not a known field')
    }
    const result: Record<string, unknown> = {}
    for (const [key, check] of entries) {
      const present = Object.hasOwn(value, key) && value[key] !== undefined
      if (key === optional && !Object.hasOwn(value, key)) continue
      result[key] = present
        ? check(value[key], `${path}.${key}`, issues)
        : fail(issues, `${path}.${key}`, 'is required (use null for no value, where allowed)')
    }
    const problem = issues.length === before && rule ? rule(result as T) : null
    if (problem) return fail(issues, `${path}.${problem.key}`, problem.message)
    return result as T
  }
}

/** Picks the object check by its `kind` field. */
function byKind<T extends { kind: string }>(variants: {
  [K in T['kind']]: Check<Extract<T, { kind: K }>>
}): Check<T> {
  return (value, path, issues) => {
    if (!isPlainObject(value)) return fail(issues, path, 'must be an object')
    const kind = value.kind
    if (typeof kind !== 'string' || !Object.hasOwn(variants, kind)) {
      const known = Object.keys(variants).join(', ')
      return fail(issues, `${path}.kind`, `must be one of: ${known}`)
    }
    return variants[kind as T['kind']](value, path, issues)
  }
}

function array<T>(item: Check<T>, uniqueKey?: (item: T) => string): Check<T[]> {
  return (value, path, issues) => {
    if (!Array.isArray(value)) return fail(issues, path, 'must be an array')
    const before = issues.length
    const result = Array.from(value, (entry, i) => item(entry, `${path}[${i}]`, issues))
    if (uniqueKey && issues.length === before) {
      const seen = new Set<string>()
      result.forEach((entry, i) => {
        const key = uniqueKey(entry)
        if (seen.has(key)) fail(issues, `${path}[${i}]`, 'duplicates an earlier entry')
        seen.add(key)
      })
    }
    return result
  }
}

function nullable<T>(check: Check<T>): Check<T | null> {
  return (value, path, issues) => (value === null ? null : check(value, path, issues))
}

function oneOf<const T extends string | number>(...allowed: T[]): Check<T> {
  return (value, path, issues) =>
    allowed.includes(value as T)
      ? (value as T)
      : fail(issues, path, `must be ${allowed.length > 1 ? 'one of: ' : ''}${allowed.join(', ')}`)
}

const version: Check<1> = (value, path, issues) =>
  value === SCHEMA_VERSION
    ? SCHEMA_VERSION
    : fail(
        issues,
        path,
        typeof value === 'number' && value > SCHEMA_VERSION
          ? 'was written by a newer Menagerie; update the plugin'
          : `must be ${SCHEMA_VERSION}`
      )

const bool: Check<boolean> = (value, path, issues) =>
  typeof value === 'boolean' ? value : fail(issues, path, 'must be true or false')

/** A non-negative integer; also used for times in milliseconds. */
const count: Check<number> = (value, path, issues) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : fail(issues, path, 'must be a non-negative integer')

function text(...rules: TextRule[]): Check<string> {
  return (value, path, issues) => {
    if (typeof value !== 'string') return fail(issues, path, 'must be a string')
    for (const rule of rules) {
      const problem = rule(value)
      if (problem) return fail(issues, path, problem)
    }
    return value
  }
}

// --- Text rules ---------------------------------------------------------------------------------

const matches =
  (pattern: RegExp, message: string): TextRule =>
  (value) =>
    pattern.test(value) ? null : message

const maxLength =
  (max: number): TextRule =>
  (value) =>
    value.length <= max ? null : `must be at most ${max} characters`

/** Lone surrogates cannot be written as UTF-8, and NUL cannot appear in text files we handle. */
const wellFormed: TextRule = (value) =>
  /[\p{Surrogate}\0]/u.test(value) ? 'contains invalid characters' : null

const singleLine: TextRule = (value) =>
  value.trim() === ''
    ? 'must not be empty'
    : /[\p{Cc}\p{Surrogate}\u2028\u2029]/u.test(value)
      ? 'must be one line without control characters'
      : null

// Windows refuses these names with any extension, so no computer may create them.
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i

const slugRule: TextRule = (value) =>
  value.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
    ? 'must be 1 to 64 lowercase letters, digits and single hyphens'
    : RESERVED_NAME.test(value)
      ? 'is a reserved file name on Windows'
      : null

/** A relative path that means the same file on Linux, macOS and Windows and cannot escape. */
const portablePath: TextRule = (value) => {
  if (value === '' || value.length > 512) return 'must be a relative path of 1 to 512 characters'
  // Backslash, drive letters, streams and wildcards are covered by the forbidden characters.
  if (/[\p{Cc}\p{Surrogate}\\:*?"<>|]/u.test(value)) return 'contains characters not allowed in paths'
  if (value !== value.normalize('NFC')) return 'must use composed (NFC) Unicode'
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      return 'must be relative, without empty, "." or ".." parts'
    }
    if (/[. ]$/.test(segment)) return 'has a part ending in a dot or space'
    if (RESERVED_NAME.test(segment)) return 'has a part that is a reserved file name on Windows'
    if (/^(?:\.git|git~\d+)$/i.test(segment)) return 'must not touch a .git folder'
  }
  return null
}

/** Case-insensitive file systems would merge paths that differ only by case. */
const foldPath = (path: string) => path.toLowerCase()

const insideFolder =
  (folder: string): TextRule =>
  (value) =>
    value.startsWith(`${folder}/`) ? null : `must be inside ${folder}/`

const localPath: TextRule = (value) =>
  singleLine(value) ??
  (/^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]|~(?:[\\/]|$))/.test(value) ? null : 'must be a full path')

const HOST = '[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?'
const REPO_PATH = '[A-Za-z0-9._~%+-]+(?:/[A-Za-z0-9._~%+-]+)*/?'
const HTTPS_REPO = new RegExp(`^https://${HOST}(?::\\d{1,5})?/(${REPO_PATH})$`)
const SSH_REPO = new RegExp(`^ssh://(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?${HOST}(?::\\d{1,5})?/(${REPO_PATH})$`)
const SCP_REPO = new RegExp(`^[A-Za-z0-9_][A-Za-z0-9._-]*@${HOST}:/?(${REPO_PATH})$`)

/**
 * HTTPS or SSH only. Refuses user info in HTTPS URLs (tokens), query strings, local paths, option
 * injection (`-u...`) and Git's command-running transports (`ext::`).
 */
const repoUrlRule: TextRule = (value) => {
  const path = (HTTPS_REPO.exec(value) ?? SSH_REPO.exec(value) ?? SCP_REPO.exec(value))?.[1]
  if (path === undefined || value.length > 2048) {
    return 'must be an https:// or SSH repository URL without a password, token or query'
  }
  if (path.startsWith('-') || path.split('/').some((part) => part === '.' || part === '..')) {
    return 'has an unsafe repository path'
  }
  return hasCredential(value) ? 'must not contain a credential' : null
}

const SECRET_WORD = '(?:api[-_]?key|access[-_]?key|key|token|secret|password|passwd|pwd|auth|authorization|credentials?|signature|sig)'
const CREDENTIAL_PATTERNS = [
  // Well-known token formats.
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[a-z]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|hf_[A-Za-z0-9]{20,}|ntn_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bbearer\s+[A-Za-z0-9+/_.=-]{8,}/i,
  // user:password@ in a URL.
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]*@/i,
  // FOO_TOKEN=..., ?api_key=..., --token=..., "Authorization: ..."
  new RegExp(`(?:^|[^A-Za-z0-9])(?:[A-Za-z0-9]+[-_])*${SECRET_WORD}["']?\\s*[=:]\\s*(?!["']?(?:bearer|basic)\\s+\\$)["']?[^\\s"'$]`, 'i'),
  // --token value
  new RegExp(`(?:^|\\s)--?(?:[A-Za-z0-9]+[-_])*${SECRET_WORD}\\s+["']?[^\\s"'$-]`, 'i')
]

/**
 * Best-effort check for credentials in URLs and commands. A match is refused; no match is not proof
 * that the text is clean. References such as `TOKEN=$TOKEN` are allowed.
 */
export function hasCredential(value: string): boolean {
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(value))
}

const noCredential: TextRule = (value) =>
  hasCredential(value) ? 'must not contain a credential; sign in on each computer instead' : null

const toolUrlRule: TextRule = (value) =>
  /^https?:\/\/[^\s/?#@\\]+(?:[/?][^\s#\\]*)?$/i.test(value)
    ? null
    : 'must be an http(s) URL without user info or a fragment'

const prUrlRule = matches(
  /^https:\/\/[^\s/?#@\\]+\/[^\s?#\\]+$/,
  'must be an https URL without user info, a query or a fragment'
)

const base64Rule = matches(
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
  'must be base64'
)

// --- Document validators ------------------------------------------------------------------------

const slug = text(slugRule)
const label = text(singleLine, maxLength(200))
/** Ids, agent names and models: passed to command lines, so never starting with a hyphen. */
const token = text(matches(/^[A-Za-z0-9][A-Za-z0-9._:/@[\]|-]{0,199}$/, 'must be a plain identifier'))
const digest = text(matches(/^sha256:[0-9a-f]{64}$/, 'must be a sha256 digest'))
const commit = text(matches(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'must be a full commit hash'))
const document = text(wellFormed)
const gitRef = text(
  maxLength(200),
  (value) => (value === 'HEAD' ? 'must name a branch, not HEAD' : null),
  matches(
    /^(?![-/.])(?!.*(?:\.\.|\/\/|\/\.|@\{|\.lock(?:\/|$)))[^\s\p{Cc}\p{Surrogate}~^:?*[\\]+(?<![/.])$/u,
    'must be a Git branch name'
  )
)
const bySlug = (item: { slug: string }) => item.slug

const manifestCheck = object<MenagerieManifest>({
  schemaVersion: version,
  kind: oneOf('menagerie')
})

const projectCheck = object<ProjectSpec>({
  schemaVersion: version,
  slug,
  name: label,
  repoUrl: text(repoUrlRule),
  baseRef: nullable(gitRef),
  directory: text(portablePath)
})

const botSource = byKind<BotSource>({
  private: object<{ kind: 'private' }>({ kind: oneOf('private') }),
  workspace: object<Extract<BotSource, { kind: 'workspace' }>>({
    kind: oneOf('workspace'),
    projectSlug: slug,
    path: text(portablePath)
  })
})

function sourcePathProblem(value: { slug: string; source: BotSource }) {
  const expected = repoPaths.workspaceBlueprint(value.slug)
  return value.source.kind === 'workspace' && value.source.path !== expected
    ? { key: 'source.path', message: `must be ${expected}` }
    : null
}

const bindingCheck = object<BotBinding>(
  { schemaVersion: version, slug, source: botSource },
  sourcePathProblem
)

const botTool = byKind<BotTool>({
  url: object<Extract<BotTool, { kind: 'url' }>>({
    kind: oneOf('url'),
    name: token,
    url: text(maxLength(2048), toolUrlRule, noCredential)
  }),
  command: object<Extract<BotTool, { kind: 'command' }>>({
    kind: oneOf('command'),
    name: token,
    command: text(
      singleLine,
      maxLength(2048),
      matches(/^[^\s-]/, 'must start with a program name'),
      noCredential
    )
  })
})

const botManifestFields = {
  schemaVersion: version,
  slug,
  name: label,
  agent: token,
  model: nullable(token),
  effort: nullable(token),
  codeWork: nullable(oneOf('self', 'workers')),
  questions: nullable(oneOf('chat', 'needs-you')),
  tools: array(botTool, (tool) => tool.name.toLowerCase())
}

const botManifestCheck = object<BotManifest>({
  ...botManifestFields,
  purpose: text(singleLine, maxLength(2000))
})

const draftPurpose = text(
  singleLine,
  maxLength(2000),
  matches(/^(?!\s*-)/, 'must not start with a hyphen')
)
const botManifestDraftCheck = object<BotManifestDraft>({
  ...botManifestFields,
  purpose: nullable((value, path, issues) =>
    typeof value === 'string' && !value.trim() ? null : draftPurpose(value, path, issues)
  )
})

function filesIn(folder: string, ...rules: TextRule[]): Check<PortableFile[]> {
  const file = object<PortableFile>(
    {
      path: text(portablePath, insideFolder(folder), ...rules),
      encoding: oneOf('utf8', 'base64'),
      content: document,
      executable: bool
    },
    ({ encoding, content }) => {
      const problem = encoding === 'base64' ? base64Rule(content) : null
      return problem ? { key: 'content', message: problem } : null
    }
  )
  const files = array(file, (item) => foldPath(item.path))
  return (value, path, issues) => {
    const before = issues.length
    const result = files(value, path, issues)
    if (issues.length > before) return result
    // A path cannot be both a file and a folder, whatever the order or letter case.
    const names = new Set(result.map((item) => foldPath(item.path)))
    result.forEach((item, i) => {
      const parts = foldPath(item.path).split('/')
      if (parts.some((_, end) => end > 0 && names.has(parts.slice(0, end).join('/')))) {
        fail(issues, `${path}[${i}].path`, 'is inside a path that is also a file')
      }
    })
    return result
  }
}

const blueprintCheck = object<BotBlueprint>({
  manifest: botManifestCheck,
  soul: document,
  // Blueprints may be shared, so anything named like memory is refused, even inside a skill.
  skills: filesIn('skills', (path) =>
    /(?:^|\/)memory(?:\.md)?(?:\/|$)/i.test(path) ? 'must not include memory in a blueprint' : null
  )
})

const memoryCheck = object<BotMemory>({ index: nullable(document), files: filesIn('memory') })

const privateBotCheck = object<PrivateBot>(
  { binding: bindingCheck, blueprint: nullable(blueprintCheck), memory: memoryCheck },
  ({ binding, blueprint }) => {
    if ((binding.source.kind === 'private') !== (blueprint !== null)) {
      return { key: 'blueprint', message: 'must be present exactly when the source is private' }
    }
    return blueprint && blueprint.manifest.slug !== binding.slug
      ? { key: 'blueprint.manifest.slug', message: 'must match the binding' }
      : null
  }
)

const privateConfigCheck = object<PrivateConfig>(
  {
    manifest: manifestCheck,
    projects: array(projectCheck, bySlug),
    bots: array(privateBotCheck, (bot) => bot.binding.slug)
  },
  ({ projects, bots }) => {
    const folders = projects.map((project) => foldPath(project.directory))
    const nested = folders.findIndex((a, i) =>
      folders.some((b, j) => i !== j && (a === b || a.startsWith(`${b}/`)))
    )
    if (nested >= 0) {
      return { key: `projects[${nested}].directory`, message: "overlaps another project's folder" }
    }
    const slugs = new Set(projects.map(bySlug))
    const orphan = bots.findIndex(
      ({ binding: { source } }) => source.kind === 'workspace' && !slugs.has(source.projectSlug)
    )
    return orphan >= 0
      ? { key: `bots[${orphan}].binding.source.projectSlug`, message: 'names an unknown project' }
      : null
  }
)

const planRequestCheck = byKind<PlanRequest>({
  connect: object<{ kind: 'connect' }>({ kind: oneOf('connect') }),
  save: object<Extract<PlanRequest, { kind: 'save' }>>({
    kind: oneOf('save'),
    projects: array(object<SaveProjectSelection>({ orcaRepoId: token, slug }), bySlug),
    bots: array(
      object<SaveBotSelection>(
        { orcaBotId: token, slug, source: botSource, manifest: nullable(botManifestDraftCheck), overwrite: bool },
        (value) => {
          if (value.overwrite && value.source.kind !== 'private') {
            return { key: 'overwrite', message: 'only private backups can be overwritten' }
          }
          return value.manifest && value.manifest.slug !== value.slug
            ? { key: 'manifest.slug', message: 'must match the selected slug' }
            : sourcePathProblem(value)
        },
        'overwrite'
      ),
      bySlug
    )
  }),
  restore: object<Extract<PlanRequest, { kind: 'restore' }>>(
    {
      kind: oneOf('restore'),
      cloneRoot: nullable(text(localPath)),
      projectSlugs: array(slug, (value) => value),
      botSlugs: array(slug, (value) => value),
      overwrite: bool
    },
    ({ overwrite, botSlugs, projectSlugs, cloneRoot }) =>
      overwrite && (botSlugs.length !== 1 || projectSlugs.length > 0 || cloneRoot !== null)
        ? { key: 'overwrite', message: 'only one bot on its own can be overwritten' }
        : null,
    'overwrite'
  ),
  'import-blueprint': object<Extract<PlanRequest, { kind: 'import-blueprint' }>>({
    kind: oneOf('import-blueprint'),
    repoUrl: text(repoUrlRule),
    baseRef: gitRef,
    botSlug: slug
  }),
  'publish-blueprint': object<Extract<PlanRequest, { kind: 'publish-blueprint' }>>(
    {
      kind: oneOf('publish-blueprint'),
      projectRepoUrl: text(repoUrlRule),
      baseRef: gitRef,
      botSlug: slug,
      bot: object<PublishBlueprintBot>({
        orcaBotId: token,
        manifest: nullable(botManifestDraftCheck),
        replaceSettings: bool
      })
    },
    (value) =>
      value.bot.manifest && value.bot.manifest.slug !== value.botSlug
        ? { key: 'bot.manifest.slug', message: 'must match the selected bot slug' }
        : null
  )
})

const publicationCheck = object<WorkspacePublication>(
  {
    botSlug: slug,
    projectSlug: slug,
    repoUrl: text(repoUrlRule),
    path: text(portablePath),
    baseRef: gitRef,
    workspaceBaseRevision: commit,
    branch: gitRef
  },
  ({ botSlug, path, branch }) => {
    const expected = repoPaths.workspaceBlueprint(botSlug)
    if (path !== expected) return { key: 'path', message: `must be ${expected}` }
    const prefix = publicationBranch(botSlug, '')
    return branch.startsWith(prefix) && /^[a-z0-9]{6,12}$/.test(branch.slice(prefix.length))
      ? null
      : { key: 'branch', message: `must be ${prefix}<short-id>` }
  }
)

const errorCheck = object<ErrorInfo>({
  code: oneOf(...ERROR_CODES),
  message: document,
  retryable: bool
})

const outcomeText = text(wellFormed, maxLength(500))

const jobOutcomeCheck = object<JobOutcome>({
  subject: nullable(outcomeText),
  problems: array(object({ path: outcomeText, message: outcomeText })),
  warnings: array(outcomeText),
  steps: array(object({ botSlug: nullable(slug), summary: outcomeText })),
  changes: array(outcomeText)
})

const jobCheck = object<JobRecord>(
  {
    schemaVersion: version,
    id: token,
    kind: oneOf('connect', 'save', 'restore', 'import-blueprint', 'publish-blueprint'),
    status: oneOf('running', 'succeeded', 'failed', 'cancelled', 'interrupted'),
    workerInstanceId: token,
    startedAt: count,
    heartbeatAt: count,
    finishedAt: nullable(count),
    childPid: nullable((value, path, issues) =>
      // 0 and 1 must never be signalled during cleanup.
      count(value, path, issues) > 1 ? (value as number) : fail(issues, path, 'must be above 1')
    ),
    progress: nullable(
      object<JobProgress>({ completed: count, total: nullable(count), message: document })
    ),
    error: nullable(errorCheck),
    planDigest: nullable(digest),
    publications: array(
      object<JobRecord['publications'][number]>({
        botSlug: slug,
        branch: gitRef,
        commit,
        prUrl: nullable(text(maxLength(2048), prUrlRule))
      }),
      (item) => item.botSlug
    ),
    outcome: nullable(jobOutcomeCheck)
  },
  (job) => {
    const running = job.status === 'running'
    if (running !== (job.finishedAt === null)) {
      return { key: 'finishedAt', message: 'must be null exactly while the job is running' }
    }
    if (!running && job.childPid !== null) {
      return { key: 'childPid', message: 'must be null once the job has finished' }
    }
    const needsError = job.status === 'failed' || job.status === 'interrupted'
    if (needsError && job.error === null) {
      return { key: 'error', message: 'is required for a failed or interrupted job' }
    }
    return (running || job.status === 'succeeded') && job.error !== null
      ? { key: 'error', message: 'must be null for a running or successful job' }
      : null
  }
)

const localStateCheck = object<LocalState>({
  schemaVersion: version,
  lastSyncedCommit: nullable(commit),
  lastSyncedAt: nullable(count),
  projects: array(object({ slug, orcaRepoId: token, path: text(localPath) }), bySlug),
  bots: array(object({ slug, orcaBotId: token, syncedDigest: nullable(digest) }), bySlug)
})

const settingsCheck = object<MenagerieSettings>({
  privateRepoUrl: nullable(text(repoUrlRule)),
  backupParentDir: nullable(text(localPath)),
  orcaCliPath: nullable(text(localPath))
})

function parser<T>(check: Check<T>): (input: unknown) => ValidationResult<T> {
  return (input) => {
    const issues: ValidationIssue[] = []
    const value = check(input, '$', issues)
    return issues.length === 0 ? { ok: true, value } : { ok: false, issues }
  }
}

// Each returns a fresh copy holding only known fields, or every problem found.
export const parseManifest = parser(manifestCheck)
export const parseProjectManifest = parser(object<{ schemaVersion: 1; kind: 'menagerie-project' }>({
  schemaVersion: version,
  kind: oneOf('menagerie-project')
}))
export const parseProject = parser(projectCheck)
export const parseBinding = parser(bindingCheck)
export const parseBotManifest = parser(botManifestCheck)
export const parseBotManifestDraft = parser(botManifestDraftCheck)
export const parseBlueprint = parser(blueprintCheck)
export const parseBotMemory = parser(memoryCheck)
export const parsePrivateConfig = parser(privateConfigCheck)
export const parseWorkspacePublication = parser(publicationCheck)
export function parseJob(input: unknown): ValidationResult<JobRecord> {
  if (isPlainObject(input) && !Object.hasOwn(input, 'outcome')) {
    input = { ...input, outcome: null }
  }
  return parser(jobCheck)(input)
}
export const parseLocalState = parser(localStateCheck)
export const parseSlug = parser(slug)
export const parseRepoUrl = parser(text(repoUrlRule))

function clean(value: unknown) {
  return typeof value === 'string' ? value.trim() || null : value
}

export function parsePlanRequest(input: unknown): ValidationResult<PlanRequest> {
  if (isPlainObject(input) && input.kind === 'restore') {
    input = { ...input, cloneRoot: clean(input.cloneRoot ?? null) }
  }
  return parser(planRequestCheck)(input)
}

export function parseMenagerieSettings(input: unknown): ValidationResult<MenagerieSettings> {
  if (isPlainObject(input)) {
    input = { ...input, privateRepoUrl: clean(input.privateRepoUrl),
      backupParentDir: clean(input.backupParentDir), orcaCliPath: clean(input.orcaCliPath) }
  }
  return parser(settingsCheck)(input)
}

/** Reads Orca's settings record: a missing or blank setting becomes null. */
export function parseSettings(raw: Readonly<Record<string, unknown>>): ValidationResult<MenagerieSettings> {
  return parseMenagerieSettings({
    privateRepoUrl: raw.privateRepoUrl ?? null,
    backupParentDir: raw.backupParentDir ?? null,
    orcaCliPath: raw.orcaCliPath ?? null
  })
}

/** Parses a JSON file's text, then validates it: `parseJsonText(text, parseProject)`. */
export function parseJsonText<T>(
  source: string,
  parse: (input: unknown) => ValidationResult<T>
): ValidationResult<T> {
  let input: unknown
  try {
    input = JSON.parse(source.replace(/^\uFEFF/, ''))
  } catch {
    // The engine's message can quote the file, so it is not passed on.
    return { ok: false, issues: [{ path: '$', message: 'is not valid JSON' }] }
  }
  return parse(input)
}
