import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MenagerieError, SCHEMA_VERSION, parseBotManifest } from './model.ts'
import { resolveBotPurpose } from './purpose.ts'

test('returns explicit trimmed draftPurpose and rejects invalid draftPurpose values', () => {
  assert.equal(
    resolveBotPurpose({
      draftPurpose: '  Reviews pull requests carefully.  ',
      existingPurpose: 'Old purpose.',
      soulMarkdown: '# Piper\n\nSome other soul line.',
      botName: 'Piper'
    }),
    'Reviews pull requests carefully.'
  )

  for (const badDraft of ['-starts-with-hyphen', '  --flag', 'line1\nline2', 'x'.repeat(2001)]) {
    assert.throws(
      () =>
        resolveBotPurpose({
          draftPurpose: badDraft,
          existingPurpose: 'Fallback.',
          soulMarkdown: 'Real text.',
          botName: 'Piper'
        }),
      (err: unknown) => err instanceof MenagerieError && err.code === 'invalid_input',
      `expected invalid_input for draftPurpose=${JSON.stringify(badDraft)}`
    )
  }
})

test('falls back to existing saved purpose when draftPurpose is null or whitespace', () => {
  assert.equal(
    resolveBotPurpose({
      draftPurpose: null,
      existingPurpose: '  Tracks release blockers.  ',
      soulMarkdown: '# Piper\n\nDifferent soul line.',
      botName: 'Piper'
    }),
    'Tracks release blockers.'
  )

  assert.equal(
    resolveBotPurpose({
      draftPurpose: '   ',
      existingPurpose: 'Keeps CI green.',
      soulMarkdown: '# Piper\n\nDifferent soul line.',
      botName: 'Piper'
    }),
    'Keeps CI green.'
  )

  // Invalid existingPurpose (leading hyphen) is ignored in favor of SOUL.md.
  assert.equal(
    resolveBotPurpose({
      draftPurpose: null,
      existingPurpose: '-not-valid',
      soulMarkdown: '# Piper\n\nHelps triage incoming issues.',
      botName: 'Piper'
    }),
    'Helps triage incoming issues.'
  )
})

test('extracts first real line from SOUL.md skipping headings, comments, code blocks, rules, and placeholders', () => {
  const soul = [
    '# Piper',
    '',
    '<!-- single-line comment -->',
    '<!--',
    '  multi-line comment',
    '-->',
    '---',
    '***',
    '```markdown',
    'Code block text should never be chosen.',
    '```',
    '~~~',
    'Tilde fenced code should also be ignored.',
    '~~~',
    'Describe Piper here...',
    'describe what piper does here.',
    '## Role',
    '> -   --  Triages   customer   bug reports\tand docs.  ',
    'Second line ignored.'
  ].join('\n')

  assert.equal(
    resolveBotPurpose({
      draftPurpose: null,
      existingPurpose: null,
      soulMarkdown: soul,
      botName: 'Piper'
    }),
    'Triages customer bug reports and docs.'
  )

  // Numbered list markers and plus/asterisk list items are stripped cleanly.
  assert.equal(
    resolveBotPurpose({
      draftPurpose: null,
      existingPurpose: null,
      soulMarkdown: '# Otto\n\n1. Checks teapot lid tolerances.\n2. Second item.',
      botName: 'Otto'
    }),
    'Checks teapot lid tolerances.'
  )

  assert.equal(
    resolveBotPurpose({
      draftPurpose: null,
      existingPurpose: null,
      soulMarkdown: '* + -- Audits SQL migrations before merge.',
      botName: 'Otto'
    }),
    'Audits SQL migrations before merge.'
  )

  // Blockquoted code fences (``` and ~~~) must be skipped rather than returning fence info strings.
  const quotedFences = [
    '# Piper',
    '> ~~~js',
    '> const ignored = true',
    '> ~~~',
    '> ```ts',
    '> export const alsoIgnored = 1',
    '> ```',
    '> > ~~~sh',
    '> > echo nested-ignored',
    '',
    'Summarizes release notes accurately.'
  ].join('\n')
  assert.equal(
    resolveBotPurpose({
      draftPurpose: null,
      existingPurpose: null,
      soulMarkdown: quotedFences,
      botName: 'Piper'
    }),
    'Summarizes release notes accurately.'
  )

  // A deeper quoted fence inside an ordinary fenced code block must NOT close the outer fence.
  assert.equal(
    resolveBotPurpose({
      draftPurpose: null,
      existingPurpose: null,
      soulMarkdown: '~~~md\n> ~~~\nExample code\n~~~\nReal purpose',
      botName: 'Piper'
    }),
    'Real purpose'
  )
})

test('caps extracted SOUL.md purpose cleanly at 200 characters without splitting surrogate pairs', () => {
  const longWords = Array.from({ length: 30 }, (_, i) => `responsibility${i}`).join(' ')
  const capped = resolveBotPurpose({
    draftPurpose: null,
    existingPurpose: null,
    soulMarkdown: `# Piper\n\n${longWords}`,
    botName: 'Piper'
  })
  assert.ok(capped.length > 0 && capped.length <= 200)
  assert.ok(!capped.endsWith(' '))
  assert.ok(!capped.startsWith('-'))

  // Long line with an emoji right on the 200 UTF-16 code unit boundary must not leave a lone surrogate.
  const withEmoji = `${'a'.repeat(199)}🌿tail`
  const cappedEmoji = resolveBotPurpose({
    draftPurpose: null,
    existingPurpose: null,
    soulMarkdown: withEmoji,
    botName: 'Fern'
  })
  assert.equal(cappedEmoji.length, 199)
  assert.equal(/[\p{Surrogate}]/u.test(cappedEmoji), false)
})

test('falls back to "Help with <name>." when SOUL.md has only placeholders, headings, or is empty', () => {
  for (const soul of [
    null,
    '',
    '   \n\n  ',
    '# Piper\n\nDescribe Piper here...\n',
    '<!-- just a comment -->\n---\n```\ncode\n```'
  ]) {
    const purpose = resolveBotPurpose({
      draftPurpose: null,
      existingPurpose: null,
      soulMarkdown: soul,
      botName: '  Piper  '
    })
    assert.equal(purpose, 'Help with Piper.')
  }

  // Leading hyphens or empty botName still produce a valid non-empty purpose.
  assert.equal(
    resolveBotPurpose({ draftPurpose: null, existingPurpose: null, soulMarkdown: null, botName: '--Scout' }),
    'Help with Scout.'
  )
  assert.equal(
    resolveBotPurpose({ draftPurpose: null, existingPurpose: null, soulMarkdown: null, botName: '---' }),
    'Help with this bot.'
  )

  // Output always passes BotManifest schema validation.
  const resolved = resolveBotPurpose({
    draftPurpose: null,
    existingPurpose: null,
    soulMarkdown: '# Fern\n\nDescribe Fern here.\n',
    botName: 'Fern'
  })
  const parsed = parseBotManifest({
    schemaVersion: SCHEMA_VERSION,
    slug: 'fern',
    name: 'Fern',
    purpose: resolved,
    agent: 'claude',
    model: null,
    effort: null,
    codeWork: null,
    questions: null,
    tools: []
  })
  assert.equal(parsed.ok, true)
})
