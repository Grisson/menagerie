// Which files may be saved, published or read. Pure: no `orca` or `node:*` imports.
// Anything not listed here stays out, and names known to hold secrets or memory are refused loudly.
import { SCHEMA_VERSION, parseProject, parseSlug, repoPaths } from '../core/model.ts'

/** What the paths are relative to. */
export type AllowlistTarget =
  /** A local bot's folder, when capturing. */
  | { kind: 'bot-folder' }
  /** The root of the private repository. */
  | { kind: 'private-repo' }
  /** The root of a project's repository. Only this bot's blueprint folder is allowed. */
  | { kind: 'workspace-blueprint'; botSlug: string }

/** `other` covers submodules, sockets, devices and the like. Links must not be followed first. */
export type DiscoveredFile = { path: string; type: 'file' | 'directory' | 'symlink' | 'other' }

export type PathVerdict =
  | { verdict: 'allowed' }
  /** Harmless, but not Menagerie's to copy. */
  | { verdict: 'ignored'; reason: string }
  /** Must never be copied; worth telling the user about. */
  | { verdict: 'rejected'; reason: string }

export type FileClassification = {
  allowed: string[]
  ignored: { path: string; reason: string }[]
  rejected: { path: string; reason: string }[]
}

const ALLOWED: PathVerdict = { verdict: 'allowed' }
const ignored = (reason: string): PathVerdict => ({ verdict: 'ignored', reason })
const rejected = (reason: string): PathVerdict => ({ verdict: 'rejected', reason })

/** Undoes letter case, look-alike forms and invisible characters some file systems skip over. */
const foldName = (name: string) =>
  name.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').trim().toLowerCase()

const foldParts = (path: string) =>
  path.split(/[\\/]/).map(foldName).filter((part) => part !== '' && part !== '.')

const SECRET_NAMES: [RegExp, string][] = [
  [/^\.env/, 'Environment files often hold passwords and keys.'],
  [/\.(?:key|pem|ppk|p12|pfx|jks|keystore)$/, 'This looks like a private key or certificate.'],
  [/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/, 'This looks like an SSH private key.'],
  [/\.enc$/, 'Encrypted files usually hold secrets.'],
  [/\.(?:sqlite|db)[^/]*$/, 'Databases can hold private data and sign-ins.'],
  [/^cookies(?:\.txt)?(?:-.*)?$/, 'Browser cookies can sign someone in as you.'],
  [/^\.(?:netrc|npmrc|pypirc|git-credentials)$/, 'This file usually holds sign-in details.']
]

/** Why a file with this path probably holds secrets, or null. Checks folder names too. */
export function secretFileReason(path: string): string | null {
  for (const segment of path.split(/[\\/]/)) {
    const found = SECRET_NAMES.find(([pattern]) => pattern.test(foldName(segment)))
    if (found) return found[1]
  }
  return null
}

const AGENT_FILES = new Set(['agents.md', 'claude.md', '.claude', '.agents'])

const isMemoryName = (segment: string) => /^memory(?:\.md.*)?$/.test(foldName(segment))

/** The core model owns the portable path rules; a project's `directory` is checked by them. */
export function isPortablePath(path: string): boolean {
  return parseProject({
    schemaVersion: SCHEMA_VERSION,
    slug: 'x',
    name: 'x',
    repoUrl: 'https://example.com/x',
    baseRef: null,
    directory: path
  }).ok
}

/** Rules that hold whatever the target is. */
function forbiddenReason(path: string): string | null {
  if (/^(?:[\\/]|[A-Za-z]:|~(?:[\\/]|$))/.test(path)) {
    return 'Only paths inside the folder are allowed, not full paths.'
  }
  const secret = secretFileReason(path)
  if (secret) return secret
  const names = path.split(/[\\/]/).map(foldName)
  if (names.some((name) => AGENT_FILES.has(name))) {
    return 'Agent instruction files are set up on each computer and are never copied.'
  }
  if (names.includes('.orca')) return "Orca's internal files are never copied."
  return isPortablePath(path) ? null : 'This path is unsafe or does not work on every computer.'
}

const MEMORY_REASON = "A bot's memory is private and never goes into a bot blueprint."
const ORCA_BOT_REASON = "This is Orca's internal bot file, not a Menagerie one."
const NOT_LISTED = 'Menagerie does not manage this file.'

function checkBlueprintPath(path: string): PathVerdict {
  if (path.split('/').some(isMemoryName)) return rejected(MEMORY_REASON)
  return path === 'bot.json' || path === 'SOUL.md' || path.startsWith('skills/')
    ? ALLOWED
    : ignored(NOT_LISTED)
}

/** The part of `path` after `folder/`, or null when it is elsewhere. */
const within = (path: string, folder: string) =>
  path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : null

function checkPrivatePath(path: string): PathVerdict {
  if (path === repoPaths.manifest) return ALLOWED
  const project = /^projects\/([^/]+)\.json$/.exec(path)?.[1]
  if (project !== undefined && parseSlug(project).ok) return ALLOWED
  const slug = /^bots\/([^/]+)\//.exec(path)?.[1]
  if (slug === undefined || !parseSlug(slug).ok) return ignored(NOT_LISTED)
  const blueprintPath = within(path, repoPaths.privateBlueprint(slug))
  if (blueprintPath !== null) return checkBlueprintPath(blueprintPath)
  if (foldName(path) === `bots/${slug}/bot.json`) return rejected(ORCA_BOT_REASON)
  return path === repoPaths.botBinding(slug) ||
    path === repoPaths.botMemoryIndex(slug) ||
    within(path, repoPaths.botMemoryDir(slug)) !== null
    ? ALLOWED
    : ignored(NOT_LISTED)
}

function checkBotFolderPath(path: string): PathVerdict {
  if (foldName(path) === 'bot.json') return rejected(ORCA_BOT_REASON)
  // Skills become part of a blueprint, so the same memory rule applies to them.
  if (path.startsWith('skills/')) return checkBlueprintPath(path)
  return path === 'SOUL.md' || path === 'MEMORY.md' || path.startsWith('memory/')
    ? ALLOWED
    : ignored(NOT_LISTED)
}

/** Checks one regular file's path. Reasons never repeat the path. */
export function checkPath(path: string, target: AllowlistTarget): PathVerdict {
  // Before every other rule, so nothing can let memory through to a shared repository.
  if (target.kind === 'workspace-blueprint' && path.split(/[\\/]/).some(isMemoryName)) {
    return rejected(MEMORY_REASON)
  }
  const forbidden = forbiddenReason(path)
  if (forbidden) return rejected(forbidden)
  switch (target.kind) {
    case 'bot-folder':
      return checkBotFolderPath(path)
    case 'private-repo':
      return checkPrivatePath(path)
    case 'workspace-blueprint': {
      if (!parseSlug(target.botSlug).ok) return rejected('The bot has no valid short name.')
      if (path === repoPaths.projectManifest) return ALLOWED
      const inside = within(path, repoPaths.workspaceBlueprint(target.botSlug))
      return inside === null
        ? ignored("This file is outside the bot blueprint folder.")
        : checkBlueprintPath(inside)
    }
    default:
      return rejected('Unknown destination.')
  }
}

/** Sorts discovered entries by what may happen to them. Only `allowed` may be read or copied. */
export function classifyFiles(
  entries: readonly DiscoveredFile[],
  target: AllowlistTarget
): FileClassification {
  // Compared the way a case-insensitive file system would, or `Skills/x` slips past `skills/x`.
  const links = new Set(entries.filter((e) => e.type === 'symlink').map((e) => foldParts(e.path).join('/')))
  const behindLink = (path: string) =>
    foldParts(path).some((_, end, parts) => links.has(parts.slice(0, end + 1).join('/')))

  const result: FileClassification = { allowed: [], ignored: [], rejected: [] }
  for (const { path, type } of entries) {
    let outcome = checkPath(path, target)
    if (outcome.verdict !== 'rejected') {
      if (behindLink(path)) {
        outcome = rejected('Links are never followed: they can point outside the folder.')
      } else if (type === 'directory') {
        outcome = ignored('Folders are not saved, only the files inside them.')
      } else if (type !== 'file') {
        outcome = rejected('Only regular files can be copied.')
      }
    }
    if (outcome.verdict === 'allowed') result.allowed.push(path)
    else result[outcome.verdict].push({ path, reason: outcome.reason })
  }
  return result
}
