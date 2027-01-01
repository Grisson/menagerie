// Pure 3-way merge logic for MEMORY.md (line-level) and text/portable bot files.
// Runs on both Node and Bun: no `orca` or `node:*` imports here.
import type { PortableFile } from './model.ts'

export type MemoryMergeInput = {
  /** Last-synced MEMORY.md content, or null on first sync / after reinstall. */
  base: string | null
  local: string | null
  remote: string | null
}

export type MemoryMergeResult = {
  /** Merged MEMORY.md content (LF line endings with trailing newline), or null when empty. */
  merged: string | null
  /**
   * Non-empty lines present in `base` and still present in `local` that were deleted on `remote`.
   * Apply uses these to invoke `orca bot memory forget --fact ... --bot ...`.
   * Always empty when `base` is null.
   */
  forgetFacts: string[]
  /** Non-empty lines added on local (or local-only when base is null). */
  localAdded: string[]
  /** Non-empty lines added on remote (or remote-only when base is null). */
  remoteAdded: string[]
  /** Non-empty lines present in `base` and removed on `local` (while still on `remote`). */
  localDeleted: string[]
  localChanged: boolean
  remoteChanged: boolean
}

export type FileConflict = {
  path: string
  reason: 'both_modified' | 'modify_delete' | 'both_added'
  base: string | null
  local: string | null
  remote: string | null
}

export type TextMergeResult = {
  path: string
  status: 'unchanged' | 'fast_forward_local' | 'fast_forward_remote' | 'conflict'
  /** Merged content when clean (null if cleanly deleted or on conflict). */
  merged: string | null
  conflict: FileConflict | null
  localChanged: boolean
  remoteChanged: boolean
}

export type PortableFileConflict = {
  path: string
  reason: 'both_modified' | 'modify_delete' | 'both_added' | 'case_collision'
  base: PortableFile | null
  local: PortableFile | null
  remote: PortableFile | null
  /** Sorted colliding paths when `reason === 'case_collision'`; empty otherwise. */
  collidingPaths: string[]
}

export type PortableFilesMergeResult = {
  /** Surviving merged files, sorted deterministically by `path`. */
  files: PortableFile[]
  conflicts: PortableFileConflict[]
  localChangedPaths: string[]
  remoteChangedPaths: string[]
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function normalizeNullableText(text: string | null): string | null {
  return text === null ? null : normalizeLineEndings(text)
}

function splitLines(text: string | null): string[] {
  if (text === null) return []
  const normalized = normalizeLineEndings(text)
  if (normalized === '') return []
  const stripped = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  return stripped.split('\n')
}

function formatLines(lines: readonly string[]): string | null {
  // Trim leading and trailing blank lines left behind by deletions, and collapse consecutive blanks.
  const cleaned: string[] = []
  for (const line of lines) {
    if (line.trim() === '') {
      if (cleaned.length > 0 && cleaned[cleaned.length - 1] !== '') {
        cleaned.push('')
      }
    } else {
      cleaned.push(line)
    }
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') {
    cleaned.pop()
  }
  return cleaned.length === 0 ? null : `${cleaned.join('\n')}\n`
}

function uniqueNonEmptyLines(lines: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function comparableMemory(text: string | null): string | null {
  return formatLines(splitLines(text))
}

const STARTER_MEMORY_NOTE =
  'One line per fact, newest first. Longer notes go in memory/<topic>.md.'

/** Orca's untouched `MEMORY.md` for a new bot. */
export function isStarterMemory(index: string | null): boolean {
  return index !== null && normalizeLineEndings(index) === `# Memory\n\n${STARTER_MEMORY_NOTE}\n`
}

/** The fact a `MEMORY.md` line states, without its bullet, date and source, or null for other lines. */
function memoryFact(line: string): string | null {
  const trimmed = line.trim()
  // Headings, tables, comments and rules are not facts to Orca either.
  if (trimmed === STARTER_MEMORY_NOTE || /^(?:#{1,6}(?:\s|$)|\||<!--|[\s*_=:-]*$)/.test(trimmed)) return null
  const text = trimmed.replace(/^[-*]\s+/, '').replace(/^\d{4}-\d{2}-\d{2}[\s:\uFF1A\u2013\u2014-]+/, '')
  const source = text.lastIndexOf(' \u00B7 from: ')
  return (source > 0 ? text.slice(0, source) : text).replace(/\s+/g, ' ').trim()
}

/**
 * Keeps only removed lines that are safe to pass to `orca bot memory forget` once `merged` is on disk.
 * Orca ignores dates and sources when it matches a fact, so a fact that `merged` still states is skipped.
 */
export function factsToForget(removed: readonly string[], merged: string | null): string[] {
  // Without a MEMORY.md there is nothing left to forget.
  if (merged === null) return []
  const kept = new Set(splitLines(merged).map(memoryFact))
  return removed.filter((line) => {
    const fact = memoryFact(line)
    // The CLI would read a leading hyphen as an option.
    return fact !== null && !kept.has(fact) && !/^\s*-(?:\s+-|\S)/.test(line)
  })
}

/**
 * Returns true when a local `SOUL.md` contains no real user edits — only empty/whitespace text,
 * an initial `# <Name>` heading, Orca's starter text or a `Describe ... here` placeholder, or just the
 * bot's one-line `purpose`. Used on fresh-machine restore (`base === null`) so an initial local
 * `SOUL.md` fast-forwards cleanly to remote while real user edits still raise a conflict.
 */
export function isInitialBotSoul(
  soul: string,
  bot: { name: string; purpose: string }
): boolean {
  const normalized = normalizeLineEndings(soul)
  const trimmed = normalized.trim()
  if (trimmed === '') return true
  // Exactly what Orca writes for a new bot. Any edit must still raise a conflict.
  if (
    normalized ===
    `# ${bot.name}\n\nDescribe ${bot.name} here: what it is for, how it talks, and what it must never do.\n`
  ) {
    return true
  }

  const nonEmptyLines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')

  if (nonEmptyLines.length === 0) return true

  const nameLower = bot.name.trim().toLowerCase()
  const purposeNorm = bot.purpose.trim()

  const first = nonEmptyLines[0]!
  const headingMatch = /^#+\s+(.+)$/.exec(first)
  const headingText = headingMatch ? headingMatch[1]!.trim().toLowerCase() : null
  const isInitialHeading =
    headingText !== null && (headingText === nameLower || headingText === 'soul')

  // Only `# <Name>` (or `# SOUL`) with nothing else.
  if (isInitialHeading && nonEmptyLines.length === 1) return true

  const bodyLines = isInitialHeading ? nonEmptyLines.slice(1) : nonEmptyLines
  if (bodyLines.length !== 1) return false

  const body = bodyLines[0]!
  if (purposeNorm !== '' && body === purposeNorm) return true
  if (/^(?:<!--\s*)?describe\b.+\bhere\.?(?:\s*-->)?$/i.test(body)) return true
  return false
}

/**
 * Three-way line-level merge for `MEMORY.md`:
 * - Lines added independently on local and remote both survive in deterministic order.
 * - Lines present in `base` and deleted on `remote` (while still on `local`) produce explicit
 *   `forgetFacts` entries.
 * - When `base` is `null` (first sync or after reinstall), deletions are NEVER inferred: the
 *   deterministic union of local and remote lines is kept and `forgetFacts` is always empty.
 */
export function mergeMemoryIndex(input: MemoryMergeInput): MemoryMergeResult {
  const baseNorm = comparableMemory(input.base)
  const localNorm = comparableMemory(input.local)
  const remoteNorm = comparableMemory(input.remote)

  const localLines = splitLines(input.local)
  const remoteLines = splitLines(input.remote)
  const localKeys = new Set(uniqueNonEmptyLines(localLines))
  const remoteKeys = new Set(uniqueNonEmptyLines(remoteLines))

  if (input.base === null) {
    const localAdded = uniqueNonEmptyLines(localLines).filter((line) => !remoteKeys.has(line))
    const remoteAdded = uniqueNonEmptyLines(remoteLines).filter((line) => !localKeys.has(line))

    let merged: string | null
    if (localNorm === remoteNorm) {
      merged = remoteNorm
    } else if (localNorm === null) {
      merged = remoteNorm
    } else if (remoteNorm === null) {
      merged = localNorm
    } else {
      const emitted = new Set<string>()
      const combined: string[] = []
      for (const line of remoteLines) {
        const key = line.trim()
        if (key === '') {
          combined.push('')
        } else if (!emitted.has(key)) {
          emitted.add(key)
          combined.push(line)
        }
      }
      for (const line of localLines) {
        const key = line.trim()
        if (key !== '' && !emitted.has(key)) {
          emitted.add(key)
          combined.push(line)
        }
      }
      merged = formatLines(combined)
    }

    return {
      merged,
      forgetFacts: [],
      localAdded,
      remoteAdded,
      localDeleted: [],
      localChanged: merged !== localNorm,
      remoteChanged: merged !== remoteNorm
    }
  }

  const baseLines = splitLines(input.base)
  const baseUnique = uniqueNonEmptyLines(baseLines)
  const baseKeys = new Set(baseUnique)

  const forgetFacts = baseUnique.filter((line) => localKeys.has(line) && !remoteKeys.has(line))
  const localDeleted = baseUnique.filter((line) => !localKeys.has(line) && remoteKeys.has(line))
  const localDeletedSet = new Set(localDeleted)
  const localAdded = uniqueNonEmptyLines(localLines).filter((line) => !baseKeys.has(line))
  const remoteAdded = uniqueNonEmptyLines(remoteLines).filter((line) => !baseKeys.has(line))

  let merged: string | null
  if (localNorm === remoteNorm) {
    merged = remoteNorm
  } else if (localNorm === baseNorm) {
    merged = remoteNorm
  } else if (remoteNorm === baseNorm) {
    merged = localNorm
  } else {
    const emitted = new Set<string>()
    const combined: string[] = []
    for (const line of remoteLines) {
      const key = line.trim()
      if (key === '') {
        combined.push('')
      } else if (!localDeletedSet.has(key) && !emitted.has(key)) {
        emitted.add(key)
        combined.push(line)
      }
    }
    for (const line of localLines) {
      const key = line.trim()
      if (key !== '' && !baseKeys.has(key) && !emitted.has(key)) {
        emitted.add(key)
        combined.push(line)
      }
    }
    merged = formatLines(combined)
  }

  return {
    merged,
    forgetFacts,
    localAdded,
    remoteAdded,
    localDeleted,
    localChanged: merged !== localNorm,
    remoteChanged: merged !== remoteNorm
  }
}

/**
 * Three-way merge for a single text file (`SOUL.md`, `memory/**`, `skills/**`).
 * Fast-forwards cleanly when only one side changed; reports an explicit conflict preserving
 * `base`, `local`, and `remote` when both sides changed differently.
 */
export function mergeTextFile(input: {
  path: string
  base: string | null
  local: string | null
  remote: string | null
}): TextMergeResult {
  const b = normalizeNullableText(input.base)
  const l = normalizeNullableText(input.local)
  const r = normalizeNullableText(input.remote)

  if (l === r) {
    return {
      path: input.path,
      status: 'unchanged',
      merged: r,
      conflict: null,
      localChanged: false,
      remoteChanged: false
    }
  }
  if (b !== null && l === b) {
    return {
      path: input.path,
      status: 'fast_forward_remote',
      merged: r,
      conflict: null,
      localChanged: true,
      remoteChanged: false
    }
  }
  if (b !== null && r === b) {
    return {
      path: input.path,
      status: 'fast_forward_local',
      merged: l,
      conflict: null,
      localChanged: false,
      remoteChanged: true
    }
  }
  if (b === null && l === null) {
    return {
      path: input.path,
      status: 'fast_forward_remote',
      merged: r,
      conflict: null,
      localChanged: true,
      remoteChanged: false
    }
  }
  if (b === null && r === null) {
    return {
      path: input.path,
      status: 'fast_forward_local',
      merged: l,
      conflict: null,
      localChanged: false,
      remoteChanged: true
    }
  }

  const reason: FileConflict['reason'] =
    b === null ? 'both_added' : l === null || r === null ? 'modify_delete' : 'both_modified'

  return {
    path: input.path,
    status: 'conflict',
    merged: null,
    conflict: {
      path: input.path,
      reason,
      base: b,
      local: l,
      remote: r
    },
    localChanged: false,
    remoteChanged: false
  }
}

function normalizePortableFile(file: PortableFile): PortableFile {
  return {
    path: file.path,
    encoding: file.encoding,
    content: file.encoding === 'utf8' ? normalizeLineEndings(file.content) : file.content,
    executable: file.executable
  }
}

function portableFilesEqual(a: PortableFile | null, b: PortableFile | null): boolean {
  if (a === null || b === null) return a === b
  return (
    a.path === b.path &&
    a.encoding === b.encoding &&
    a.executable === b.executable &&
    a.content === b.content
  )
}

function sortStrings(values: string[]): string[] {
  return values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function groupPortableFiles(
  files: readonly PortableFile[] | null
): Map<string, PortableFile[]> {
  const map = new Map<string, PortableFile[]>()
  if (files === null) return map
  for (const file of files) {
    const key = file.path.toLowerCase()
    const list = map.get(key)
    const normalized = normalizePortableFile(file)
    if (list === undefined) {
      map.set(key, [normalized])
    } else {
      list.push(normalized)
    }
  }
  for (const list of map.values()) {
    list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }
  return map
}

/**
 * Three-way merge for sets of `PortableFile` entries (`skills/**` or `memory/**`).
 * Matches files case-insensitively to prevent cross-OS case clashes, reports intra-side
 * case-colliding files as explicit conflicts rather than dropping them, never infers deletions
 * when either side's collection is absent (`null`), fast-forwards single-sided edits/additions/
 * deletions, and emits explicit conflicts preserving both sides on divergence.
 */
export function mergePortableFiles(input: {
  base: readonly PortableFile[] | null
  local: readonly PortableFile[] | null
  remote: readonly PortableFile[] | null
}): PortableFilesMergeResult {
  // When either local or remote collection is absent (null), do not infer deletions from base.
  const effectiveBase =
    input.base === null || input.local === null || input.remote === null ? null : input.base
  const baseMap = groupPortableFiles(effectiveBase)
  const localMap = groupPortableFiles(input.local)
  const remoteMap = groupPortableFiles(input.remote)

  const allKeys = sortStrings(
    Array.from(new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]))
  )

  const files: PortableFile[] = []
  const conflicts: PortableFileConflict[] = []
  const localChangedPaths: string[] = []
  const remoteChangedPaths: string[] = []

  for (const key of allKeys) {
    const bList = baseMap.get(key) ?? []
    const lList = localMap.get(key) ?? []
    const rList = remoteMap.get(key) ?? []

    if (bList.length > 1 || lList.length > 1 || rList.length > 1) {
      const collidingPaths = sortStrings(
        Array.from(new Set([...bList, ...lList, ...rList].map((item) => item.path)))
      )
      conflicts.push({
        path: collidingPaths[0] ?? key,
        reason: 'case_collision',
        base: bList[0] ?? null,
        local: lList[0] ?? null,
        remote: rList[0] ?? null,
        collidingPaths
      })
      continue
    }

    const b = bList[0] ?? null
    const l = lList[0] ?? null
    const r = rList[0] ?? null
    const displayPath = r?.path ?? l?.path ?? b?.path ?? key

    if (portableFilesEqual(l, r)) {
      if (r !== null) files.push(r)
      continue
    }

    if (b !== null && portableFilesEqual(l, b)) {
      // Only remote changed (modified or deleted).
      if (r !== null) files.push(r)
      localChangedPaths.push(displayPath)
      continue
    }

    if (b !== null && portableFilesEqual(r, b)) {
      // Only local changed (modified or deleted).
      if (l !== null) files.push(l)
      remoteChangedPaths.push(displayPath)
      continue
    }

    if (b === null && l === null && r !== null) {
      // Added on remote (or first sync with remote-only file).
      files.push(r)
      localChangedPaths.push(r.path)
      continue
    }

    if (b === null && r === null && l !== null) {
      // Added on local (or first sync with local-only file).
      files.push(l)
      remoteChangedPaths.push(l.path)
      continue
    }

    const reason: PortableFileConflict['reason'] =
      b === null ? 'both_added' : l === null || r === null ? 'modify_delete' : 'both_modified'

    conflicts.push({
      path: displayPath,
      reason,
      base: b,
      local: l,
      remote: r,
      collidingPaths: []
    })
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  conflicts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  sortStrings(localChangedPaths)
  sortStrings(remoteChangedPaths)

  return { files, conflicts, localChangedPaths, remoteChangedPaths }
}
