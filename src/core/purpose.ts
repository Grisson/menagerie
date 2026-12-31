// Pure optional bot purpose resolution for Menagerie v0.2.0.
// Runs on both Node and Bun: no `orca` or `node:*` imports here.
import { MenagerieError } from './model.ts'

const MAX_EXPLICIT_PURPOSE_LENGTH = 2000
const MAX_DERIVED_PURPOSE_LENGTH = 200
const SINGLE_LINE_FORBIDDEN = /[\p{Cc}\p{Surrogate}\u2028\u2029]/u
const PLACEHOLDER_LINE = /^describe\b.*\bhere\b/i
const HEADING_LINE = /^#{1,6}(?:\s|$)/
const HORIZONTAL_RULE = /^(?:[-*_]\s*){3,}$/
const CODE_FENCE = /^\s*(`{3,}|~{3,})/

export type ResolveBotPurposeInput = {
  draftPurpose?: string | null
  existingPurpose?: string | null
  soulMarkdown?: string | null
  botName: string
}

function capLength(text: string, max: number): string {
  if (text.length <= max) return text
  let end = max
  // Avoid splitting a UTF-16 surrogate pair.
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  const slice = text.slice(0, end)
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= Math.floor(max * 0.6) ? slice.slice(0, lastSpace) : slice
  return cut.trimEnd()
}

function sanitizeLine(raw: string): string {
  return raw
    .replace(/[\p{Cc}\p{Surrogate}\u2028\u2029]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function isValidPurpose(value: string): boolean {
  return (
    value !== '' &&
    value.length <= MAX_EXPLICIT_PURPOSE_LENGTH &&
    !SINGLE_LINE_FORBIDDEN.test(value) &&
    !value.startsWith('-')
  )
}

function stripLeadingMarkdownMarkers(line: string): string {
  let current = line.trim()
  while (current !== '') {
    const next = current
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .trim()
    if (next === current) break
    current = next
  }
  return current
}

function stripBlockquotePrefix(raw: string): { quoteDepth: number; rest: string } {
  let rest = raw
  let quoteDepth = 0
  while (true) {
    const match = /^\s*>\s?(.*)$/.exec(rest)
    if (!match) break
    quoteDepth += 1
    rest = match[1]!
  }
  return { quoteDepth, rest }
}

function extractPurposeFromSoul(soulMarkdown: string): string | null {
  const lines = soulMarkdown.replace(/\r\n?/g, '\n').split('\n')
  let fenceChar: '`' | '~' | null = null
  let fenceLength = 0
  let fenceQuoteDepth = 0
  let inHtmlComment = false

  for (const rawLine of lines) {
    if (fenceChar !== null) {
      const { quoteDepth, rest } = stripBlockquotePrefix(rawLine)
      if (quoteDepth === fenceQuoteDepth) {
        const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(rest)
        if (
          closeMatch &&
          closeMatch[1]![0] === fenceChar &&
          closeMatch[1]!.length >= fenceLength
        ) {
          fenceChar = null
          fenceLength = 0
          fenceQuoteDepth = 0
        }
        continue
      }
      if (quoteDepth > fenceQuoteDepth) {
        // Deeper quoted lines inside a fenced code block are literal code, not a closing fence.
        continue
      }
      // Leaving the blockquote automatically closes any code fence opened inside it.
      fenceChar = null
      fenceLength = 0
      fenceQuoteDepth = 0
    }

    // Strip HTML comments (both single-line and multi-line) before checking code fences or text.
    let line = ''
    let cursor = 0
    while (cursor < rawLine.length) {
      if (inHtmlComment) {
        const endIdx = rawLine.indexOf('-->', cursor)
        if (endIdx === -1) {
          cursor = rawLine.length
        } else {
          inHtmlComment = false
          cursor = endIdx + 3
        }
      } else {
        const startIdx = rawLine.indexOf('<!--', cursor)
        if (startIdx === -1) {
          line += rawLine.slice(cursor)
          cursor = rawLine.length
        } else {
          line += rawLine.slice(cursor, startIdx)
          inHtmlComment = true
          cursor = startIdx + 4
        }
      }
    }

    const { quoteDepth, rest: unquoted } = stripBlockquotePrefix(line)
    const fenceMatch = CODE_FENCE.exec(unquoted)
    if (fenceMatch) {
      fenceChar = fenceMatch[1]![0] as '`' | '~'
      fenceLength = fenceMatch[1]!.length
      fenceQuoteDepth = quoteDepth
      continue
    }

    const trimmed = line.trim()
    if (trimmed === '' || HEADING_LINE.test(trimmed) || HORIZONTAL_RULE.test(trimmed)) {
      continue
    }

    const stripped = stripLeadingMarkdownMarkers(trimmed)
    const strippedFence = CODE_FENCE.exec(stripped)
    if (strippedFence) {
      fenceChar = strippedFence[1]![0] as '`' | '~'
      fenceLength = strippedFence[1]!.length
      fenceQuoteDepth = quoteDepth
      continue
    }
    if (stripped === '' || HEADING_LINE.test(stripped) || HORIZONTAL_RULE.test(stripped)) {
      continue
    }

    const cleaned = sanitizeLine(stripped).replace(/^[-\s]+/, '')
    if (cleaned === '' || PLACEHOLDER_LINE.test(cleaned)) {
      continue
    }

    const capped = capLength(cleaned, MAX_DERIVED_PURPOSE_LENGTH)
    if (capped !== '' && !capped.startsWith('-')) {
      return capped
    }
  }

  return null
}

/**
 * Resolves a valid, SCHEMA_VERSION = 1 compatible non-empty `BotManifest.purpose`:
 * 1. Explicit non-empty `draftPurpose` (validated; rejects leading `-` or control chars).
 * 2. Valid non-empty `existingPurpose` from a previously saved manifest.
 * 3. First real non-placeholder text line extracted from `soulMarkdown` (capped at 200 chars).
 * 4. Fallback `"Help with <cleanName>."`.
 */
export function resolveBotPurpose(input: ResolveBotPurposeInput): string {
  if (input.draftPurpose !== undefined && input.draftPurpose !== null) {
    const trimmed = input.draftPurpose.trim()
    if (trimmed !== '') {
      if (SINGLE_LINE_FORBIDDEN.test(trimmed)) {
        throw new MenagerieError(
          'invalid_input',
          'Bot purpose must be one line without control characters.'
        )
      }
      if (trimmed.length > MAX_EXPLICIT_PURPOSE_LENGTH) {
        throw new MenagerieError(
          'invalid_input',
          `Bot purpose must be at most ${MAX_EXPLICIT_PURPOSE_LENGTH} characters.`
        )
      }
      if (trimmed.startsWith('-')) {
        throw new MenagerieError('invalid_input', 'Bot purpose must not start with a hyphen.')
      }
      return trimmed
    }
  }

  if (input.existingPurpose !== undefined && input.existingPurpose !== null) {
    const trimmed = input.existingPurpose.trim()
    if (isValidPurpose(trimmed)) {
      return trimmed
    }
  }

  if (input.soulMarkdown !== undefined && input.soulMarkdown !== null) {
    const extracted = extractPurposeFromSoul(input.soulMarkdown)
    if (extracted !== null) {
      return extracted
    }
  }

  const rawCleanName = sanitizeLine(input.botName).replace(/^[-\s]+/, '')
  const fallbackName = rawCleanName === '' ? 'this bot' : rawCleanName
  const prefix = 'Help with '
  const suffix = '.'
  const maxNameLength = MAX_DERIVED_PURPOSE_LENGTH - prefix.length - suffix.length
  const cleanName = capLength(fallbackName, maxNameLength) || 'this bot'
  return `${prefix}${cleanName}${suffix}`
}
