// Finds credentials before anything is saved, committed or pushed. Pure: no `orca` or `node:*`
// imports. Findings say where and what kind, NEVER what was found: not even part of the text.
// Content that cannot be read is itself a finding, and there is no way to skip one.
import { MenagerieError, hasCredential, parseRepoUrl } from '../core/model.ts'
import type { BotTool, PortableFile } from '../core/model.ts'
import { isPortablePath, secretFileReason } from './allowlist.ts'

const MESSAGES = {
  'github-token': 'Looks like a GitHub token.',
  'openai-key': 'Looks like an OpenAI-style API key.',
  'anthropic-key': 'Looks like an Anthropic API key.',
  'google-key': 'Looks like a Google API key or token.',
  'aws-key': 'Looks like an AWS access key.',
  'slack-token': 'Looks like a Slack token or webhook.',
  'stripe-key': 'Looks like a Stripe key.',
  'service-token': 'Looks like an access token for an online service.',
  'private-key': 'Contains a private key.',
  jwt: 'Looks like a sign-in token (JWT).',
  cookie: 'Looks like a browser cookie that can sign someone in.',
  'auth-header': 'Looks like a sign-in header with its token.',
  'credential-url': 'This address contains a user name, password or token.',
  'secret-assignment': 'Looks like a password, key or token written out in full.',
  'secret-file': 'This kind of file usually holds secrets.',
  unscannable: 'This could not be checked for secrets, so it is treated as unsafe.'
} as const

export type SecretRule = keyof typeof MESSAGES

export type SecretFinding = {
  /** Where it was found, or `[redacted]` when that is not a plain, safe relative path. */
  path: string
  /** From 1; null when the finding is not about one line. */
  line: number | null
  rule: SecretRule
  /** One fixed sentence per rule. */
  message: string
}

// --- Patterns -----------------------------------------------------------------------------------

/** Formats that are secrets wherever they appear, even stuck to other text. */
const TOKENS: [SecretRule, RegExp][] = [
  ['github-token', new RegExp(`(?:gh[pousr]_[A-Za-z0-9_.-]{20,}|github_pat_[A-Za-z0-9_]{20,})`, 'g')],
  ['anthropic-key', new RegExp(`sk-ant-[A-Za-z0-9_-]{16,}`, 'g')],
  ['openai-key', new RegExp(`sk-(?!ant-)[A-Za-z0-9_-]{16,}`, 'g')],
  ['google-key', new RegExp(`(?:AIza[\\w-]{30,}|GOCSPX-[\\w-]{20,}|ya29\\.[\\w-]{20,}|AQ\\.[\\w-]{30,})`, 'g')],
  ['aws-key', new RegExp(`(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}`, 'g')],
  ['slack-token', new RegExp(`(?:xox[a-z](?:\\.xox[a-z])?-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9/_-]{16,})`, 'g')],
  ['stripe-key', new RegExp(`(?:[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=]{16,})`, 'g')],
  ['service-token', new RegExp(`(?:glpat-[\\w-]{16,}|hf_[A-Za-z0-9]{20,}|ntn_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{30,}|SG\\.[\\w-]{16,}\\.[\\w-]{16,})`, 'g')],
  // The match runs to the end of the key, so a diff that only adds the body still counts.
  ['private-key', /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END|$)/g],
  ['private-key', /PuTTY-User-Key-File-\d/g],
  // Takes a whole dotted part at once, which keeps this fast; `JWT_HEADER` then looks inside it.
  ['jwt', /(?<![\w-])[\w-]{11,}(?=(\.[\w-]*\.[\w-]*))/g]
]

const JWT_HEADER = /eyJ[\w-]{8}/

/**
 * Whether a match is only the end of ordinary words: `task-list-for-monday`, `disk_test_results`.
 * `match` directly follows a letter or digit. Judges everything after the prefix, part by part.
 */
function isWordEnding(match: string): boolean {
  const prefix = /^(?:sk-(?!(?:proj|svcacct|admin|ant)-)|[sr]k_(?:live|test)_|gh[a-z]_)/.exec(match)?.[0]
  if (prefix === undefined) return false
  const payload = match.slice(prefix.length)
  if (prefix !== 'sk-' && /[A-Z\d]/.test(payload)) return false
  let codes = 0
  return payload
    .split(/[-_.]+/)
    .filter((part) => part !== '')
    .every((part) =>
      /^(?:[a-z]{1,3}|[A-Z][a-z]{1,2}|\d{1,4})$/.test(part) ||
      (/^[A-Za-z]+$/.test(part) && isWordy(part)) ||
      // One short code is fine, as in `task-T3-review-notes`.
      (part.length <= 3 && ++codes === 1)
    )
}

/** Text up to a closing quote, or up to a space when not quoted. Exactly one group matches. */
const VALUE = '(?:"([^"\\n]{0,500})|\'([^\'\\n]{0,500})|`([^`\\n]{0,500})|([^\\s"\'`,;]{1,500}))'

/** Formats that are only secret when the value is real, not a reference such as `$TOKEN`. */
const REFERENCED: [SecretRule, RegExp, (value: string) => boolean][] = [
  ['credential-url', /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/@:"'<>]{0,500}:(?!\d{1,5}\/)([^\s@"']{1,500})@/gi, () => true],
  // A user name on its own is often a token. SSH addresses need theirs, so only HTTP counts.
  ['credential-url', /(?<![a-z0-9+.-])https?:\/\/([^\s/?#@:"']{1,500}):?@/gi, () => true],
  ['auth-header', new RegExp(`authorization["'\`*\\]]{0,3}[ \\t]{0,8}[:=][ \\t*]{0,8}["'\`]?(?:bearer|basic|token)[ \\t]+${VALUE}`, 'gi'), (v) => !AUTH_WORDS.test(v)],
  ['auth-header', new RegExp(`authorization["'\`*\\]]{0,3}[ \\t]{0,8}[:=][ \\t*]{0,8}${VALUE}`, 'gi'), (v) => v.length >= 8 && /\d/.test(v)],
  ['auth-header', /\bbearer[ \t]+([A-Za-z0-9+/_.=~-]{4,500})/gi, (v) => /\d/.test(v) || (v.length >= 8 && !AUTH_WORDS.test(v))],
  // "Basic" is an everyday word, so what follows has to look encoded.
  ['auth-header', /\bbasic[ \t]+([A-Za-z0-9+/_=-]{8,500})/gi, (v) => /\d|=$/.test(v) || looksRandom(v)],
  ['cookie', /(?<![\w-])(?:session|sid|connect\.sid)=([^\s;"'`&,]{4,500})/gi, (v) => !isExpression(v)],
  ['secret-assignment', /<[\w:.-]{0,40}(?:key|token|secret|password|passwd)>([^<>\s]{4,500})<\//gi, () => true],
  ['secret-assignment', /\bcurl\b[^\n]{0,300}?\s(?:-u|--user)[ \t=]*["']?[^\s:"'$]{1,100}:([^\s"']{1,500})/gi, () => true]
]

/** Where a list of cookies starts. After `=`, only when one follows, or it is ordinary code. */
const COOKIE_HEADER =
  /(set-)?cookies?["'`*\]]{0,3}[ \t]{0,8}(?::|(=)(?=[ \t*]{0,8}["'`]?[^\s=;:/?"'`]{1,100}=))[ \t*]{0,8}["'`]?/gi
const CURL_COOKIE =
  /\bcurl\b[^\n]{0,300}?\s(?:-b|--cookie)[ \t=]*(?:"([^"\r\n]{1,4000})|'([^'\r\n]{1,4000})|([^\s"']{1,4000}))/gi
const COOKIE_ATTRIBUTE = /^(?:path|domain|expires|max-age|samesite|priority)$/i

/** The real values in `a=1; b=2`, looking at each cookie on its own. */
function cookieValues(list: string, withAttributes: boolean): string[] {
  return list.split(';').flatMap((part) => {
    const [, name = '', value = ''] = /^\s*([^\s=:/?"'`]{1,100})=["'`]?([^\s"'`]+)/.exec(part) ?? []
    const skipped = value === '' || isPlaceholder(value) || (withAttributes && COOKIE_ATTRIBUTE.test(name))
    return skipped ? [] : [value]
  })
}

/** What follows "bearer" in a sentence. */
const AUTH_WORDS =
  /^(?:auth|authentication|authorization|certificates?|credentials?|tokens?|schemes?|security|securities|instruments?|headers?|strategy|requests?|required|optional|and|or|is|format|values?)[.,:]?$/i

const STRONG_NAME =
  '(?:api|access|secret|private|signing|encryption|auth|service|master|account)[-_ ]?key(?:[-_]?id)?|token|secret|password|passwd|passphrase|passcode|(?<![a-z])pass|(?<=[-_;?&])pwd|credentials?|authorization'
const COOKIE_NAME = '(?:session|auth)[-_ ]?cookie|sess(?:ion)?[-_ ]?id'
/** Too common to be suspicious unless the value looks random. */
const WEAK_NAME = '(?:key|token|secret|password)s|key|auth|cookies?|signature|sig|pwd'

const ASSIGNMENT = new RegExp(
  `(?:(${COOKIE_NAME})|(${STRONG_NAME})|(${WEAK_NAME}))` +
    '(?:[-_]?(?:prod|production|dev|test|staging|live|value|base|\\d{1,3}))?' +
    '["\'`*\\])?]{0,4}([ \\t]{0,8})' +
    // Not a comparison, an arrow function or a `scheme://`. A `|` separates table cells.
    '(:=|=(?![=>])|=>(?=[ \\t]{0,8}["\'`])|:(?!//)|\\|(?!\\|)|(?<=[ \\t])is(?=[ \\t]))[*_]{0,3}(?:[ \\t]{0,8}\\[)?' +
    // A quoted value, or a YAML block, may start on the next line.
    '(?:[ \\t]{0,20}(?:[\\r\\n]{1,2}[ \\t]{0,40})?(?=["\'`])|[ \\t]{0,20}(?:[|>][-+]?[ \\t]*[\\r\\n]{1,2}[ \\t]{0,40})?)' +
    VALUE,
  'gi'
)
const FLAG = new RegExp(`(?<![\\w-])--?(?:[a-z0-9]{1,20}[-_]){0,3}(?:${STRONG_NAME})[ \\t]+${VALUE}`, 'gi')

// --- Judging values -----------------------------------------------------------------------------

/** A mention of a secret kept elsewhere, or a value blanked out. Never a guess about real words. */
function isReference(raw: string): boolean {
  const value = raw.trim().replace(/^(?:bearer|basic|token)\s+/i, '').replace(/(?<!\{[^}]*|\([^)]*)[)\]}.]+$/, '')
  return (
    /^(?:\$\{[A-Za-z_][\w.]*\}|\$(?:env:)?(?:[A-Z_][A-Z0-9_]*|[a-z_]+)|\$\(.*\)|%[A-Z_][A-Z0-9_]*%)(?:$|[&\\])/.test(value) ||
    /^\$?\{+[A-Za-z_. $-]*\}+$/.test(value) ||
    /^<[A-Za-z_ .-]*>?$/.test(value) ||
    /^\[?(?:redacted|hidden|removed|omitted)\]?$/i.test(value) ||
    /^(?:x+|\*+|\.+|…|-+|_+)$/i.test(value)
  )
}

/** A reference, an obvious blank to fill in, or the name of a type. */
function isPlaceholder(raw: string): boolean {
  const value = raw.trim().replace(/[)\]}.]+$/, '')
  return (
    isReference(raw) ||
    /^(?:bearer|basic)$/i.test(value) ||
    /^(?:your|insert|replace|example|placeholder)(?:[-_ ][A-Za-z]+)*$/i.test(value) ||
    /^(?:null|none|nil|undefined|true|false|string|str|text|number|integer|int|bool|boolean|bytes|object|any|unknown|void|never|required|optional|empty|unset|missing|invalid|expired)\??$/i.test(value)
  )
}

/** Code that fetches a value rather than containing it. */
const isExpression = (value: string) =>
  /^(?:[A-Za-z_.]+[([]|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+\()/.test(value) ||
  /^(?:process|os|env|self|this|args|config|options|opts|settings|secrets|request|req|ctx|context|props|params|state)(?:\??\.[A-Za-z_]\w*)+[);]*$/.test(value)

/** Bits per character. */
function entropy(value: string): number {
  const counts = new Map<string, number>()
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1)
  let bits = 0
  for (const count of counts.values()) bits -= (count / value.length) * Math.log2(count / value.length)
  return bits
}

/** Made of pronounceable parts, like `userProfileSettings` or `path/to-file`. */
function isWordy(value: string): boolean {
  const parts = value.match(/[A-Z]?[a-z]+|[A-Z]+/g) ?? []
  const letters = parts.join('').length
  return (
    parts.length > 0 &&
    letters / parts.length >= 3.5 &&
    parts.every(
      (part) =>
        (part.length <= 15 || (part.length <= 24 && entropy(part) < 3.55)) &&
        (part.length < 4 || (/[aeiouy]/i.test(part) && !/[^aeiouy]{6}/i.test(part)))
    )
  )
}

/** For file names and addresses, where long readable names are normal. */
const looksScrambled = (value: string) =>
  value.length >= 16 && /[A-Za-z]/.test(value) && entropy(value) >= 3.3 && (/\d/.test(value) || !isWordy(value))

/**
 * For assigned values: also catches made-up words, which read well but use more letters than names
 * do. `defaultWorkspaceConfiguration` is 4.047, so 4.05 is as low as this can go. File paths mix
 * many words, so they are only judged as names.
 */
const looksRandom = (value: string) =>
  looksScrambled(value) ||
  (value.length >= 16 && /[A-Za-z]/.test(value) && !value.includes('/') && entropy(value) >= 4.05)

const SECRET_WORD = /key|token|secret|pass|credential|cookie/i

function isRealSecret(value: string, operator: string, quoted: boolean, spaced: boolean, alone: boolean) {
  if (value.length < 3 || isPlaceholder(value)) return false
  if (quoted) {
    // Labels such as "Enter your password" are not passwords.
    return !(/\s/.test(value.trim()) && !/\d/.test(value) && SECRET_WORD.test(value))
  }
  if (operator === '|') return looksRandom(value)
  if (isExpression(value) || /^(?:~|\.{1,2})\//.test(value)) return false
  if (/^[\d.,]+$/.test(value)) return value.length >= 6
  const plainWord = /^[A-Za-z_'().-]+$/.test(value)
  // `password=swordfish`, but not `token = value;` in code.
  if (operator.endsWith('=')) return !plainWord || !spaced || alone
  if (!plainWord) return value.length >= 4 && /\d|[!@#$%^&+=\\~]/.test(value)
  // `password: swordfish` on its own line, but not a sentence or a type.
  return operator === ':' && alone && value.length >= 4 && !SECRET_WORD.test(value)
}

// --- Scanning text ------------------------------------------------------------------------------

type Hit = { rule: SecretRule; line: number; endLine: number }

const ENDS_LINE = /^[ \t*_`]*(?:[\r\n]|$)/

const groupOf = (match: RegExpExecArray, first: number) =>
  match.slice(first).find((group) => group !== undefined) ?? ''

/** `value` is the secret itself. It must never leave this file. */
type RawHit = { rule: SecretRule; start: number; end: number; value: string }

function* rawHits(text: string): Generator<RawHit> {
  const at = (rule: SecretRule, match: RegExpExecArray, value: string): RawHit => ({
    rule,
    start: match.index,
    end: match.index + match[0].length,
    value
  })
  for (const [rule, pattern] of TOKENS) {
    for (const match of text.matchAll(pattern)) {
      if (rule === 'jwt' && !JWT_HEADER.test(match[0])) continue
      if (/[A-Za-z0-9]/.test(text[match.index - 1] ?? '') && isWordEnding(match[0])) continue
      yield at(rule, match, match[0] + (match[1] ?? ''))
    }
  }
  for (const [rule, pattern, isReal] of REFERENCED) {
    for (const match of text.matchAll(pattern)) {
      const value = groupOf(match, 1)
      const skipped = rule === 'credential-url' ? isReference(value) : isPlaceholder(value)
      if (!skipped && isReal(value)) yield at(rule, match, value)
    }
  }
  const cookieHeaders = [...text.matchAll(COOKIE_HEADER)]
  for (const [i, match] of cookieHeaders.entries()) {
    // Up to the end of the line or the next header.
    const rest = text.slice(match.index + match[0].length, cookieHeaders[i + 1]?.index)
    const list = rest.split(/[\r\n]/, 1)[0] ?? ''
    const withAttributes = match[1] !== undefined || match[2] !== undefined
    for (const value of cookieValues(list, withAttributes)) yield at('cookie', match, value)
  }
  for (const match of text.matchAll(CURL_COOKIE)) {
    for (const value of cookieValues(groupOf(match, 1), false)) yield at('cookie', match, value)
  }
  for (const match of text.matchAll(FLAG)) {
    const value = groupOf(match, 1)
    const quoted = match[4] === undefined
    const alone = ENDS_LINE.test(text.slice(match.index + match[0].length).slice(0, 20))
    const plain = /^[A-Za-z_'().-]+$/.test(value)
    if (value.length >= 4 && !isPlaceholder(value) && (quoted || alone || !plain || looksRandom(value))) {
      yield at('secret-assignment', match, value)
    }
  }
  // A private copy, because the position is moved by hand.
  const assignment = new RegExp(ASSIGNMENT)
  for (let match = assignment.exec(text); match; match = assignment.exec(text)) {
    const [, cookie, strong, , space = '', operator = ''] = match
    const value = groupOf(match, 6)
    const end = match.index + match[0].length
    const quoted = match[9] === undefined
    const spaced = space !== '' || /[ \t]/.test(match[0].slice(0, -value.length).slice(-1))
    const alone = ENDS_LINE.test(text.slice(end, end + 20))
    const real =
      cookie !== undefined || strong !== undefined
        ? isRealSecret(value, operator, quoted, spaced, alone)
        : !isPlaceholder(value) && !isExpression(value) && looksRandom(value)
    if (real) yield at(cookie === undefined ? 'secret-assignment' : 'cookie', match, value)
    // The skipped or matched value can hold another assignment, as in `?token=$A&secret=...`.
    assignment.lastIndex = Math.max(match.index + 1, end - value.length)
  }
}

/**
 * Line breaks that only exist after decoding become `\r`. It still separates values, but `\n` is
 * what lines are counted by, so every offset in the decoded text stays on its line in the source.
 */
const decodedChar = (hex: string) => {
  const code = parseInt(hex, 16)
  if (code > 0x10ffff) return ' '
  return [0x0a, 0x0d, 0x85, 0x2028, 0x2029].includes(code) ? '\r' : String.fromCodePoint(code)
}

/** The text as a program would read it: escapes decoded, invisible characters gone, same lines. */
function decoded(text: string): string {
  return text
    .replace(/(?<!\\)\\+u(?:([0-9a-f]{4})|\{([0-9a-f]{1,6})\})/gi, (_, a?: string, b?: string) => decodedChar(a ?? b ?? '20'))
    .replace(/(?<!\\)\\+x([0-9a-f]{2})/gi, (_, hex: string) => decodedChar(hex))
    .replace(/%(0[ad]|[2-7][0-9a-f])/gi, (_, hex: string) => decodedChar(hex))
    .replace(/(?<!\\)\\+[nr]/g, '\r')
    .replace(/(?<!\\)\\+t/g, '\t')
    .replace(/(?<!\\)\\+(["'/])/g, '$1')
    .replace(/[\0\u200b-\u200d\u2060\ufeff\u00ad]/g, '')
}

/** One hit per line and rule, in line order. The secrets themselves are added to `secrets`. */
function findHits(text: string, secrets: Set<string>): Hit[] {
  const hits = new Map<string, Hit>()
  const plain = decoded(text)
  for (const version of plain === text ? [text] : [text, plain]) {
    const found = [...rawHits(version)].sort((a, b) => a.start - b.start)
    let line = 1
    let position = 0
    for (const { rule, start, end, value } of found) {
      secrets.add(value)
      for (; position < start; position++) if (version[position] === '\n') line++
      const endLine = line + (version.slice(start, end).match(/\n/g)?.length ?? 0)
      const key = `${line} ${endLine} ${rule}`
      if (!hits.has(key)) hits.set(key, { rule, line, endLine })
    }
  }
  return [...hits.values()].sort((a, b) => a.line - b.line)
}

const isClean = (text: string) => findHits(text, new Set()).length === 0

const COMMIT_TEXT = '(commit details)'
const UNKNOWN_FILE = '(unknown file)'
const REDACTED = '[redacted]'

/**
 * The path as given, or a fixed label. All or nothing: cutting out only the part that looks secret
 * can leave the rest of it behind. Callers may pass anything here, so whatever is not a plain
 * relative path (an address, a command, an assignment) is replaced as well.
 */
function safePath(path: unknown): string {
  if (path === COMMIT_TEXT || path === UNKNOWN_FILE) return path
  return typeof path === 'string' &&
    !path.includes('=') &&
    isPortablePath(path) &&
    isClean(path) &&
    !hasCredential(path) &&
    !path.split('/').some(looksScrambled)
    ? path
    : REDACTED
}

/** The only place findings are made, so none can carry anything but these four fields. */
function finding(path: unknown, line: number | null, rule: SecretRule): SecretFinding {
  return { path: safePath(path), line, rule, message: MESSAGES[rule] }
}

/** Whether a path repeats a found secret, or any longer part of one, in any letter case. */
function repeatsSecret(path: string, needles: readonly string[]): boolean {
  const names = [path, decoded(path)].map((name) => name.normalize('NFKC').toLowerCase())
  return needles.some((needle) => names.some((name) => name.includes(needle)))
}

/**
 * Runs a scan, then hides every path that repeats a secret found anywhere in it. A phrase that
 * looks harmless in a path is only known to be a secret once the contents have been read.
 */
function report(scan: (secrets: Set<string>) => SecretFinding[]): SecretFinding[] {
  const secrets = new Set<string>()
  const findings = scan(secrets)
  const needles = new Set<string>()
  for (const secret of secrets) {
    const value = secret.normalize('NFKC').toLowerCase()
    // A key block has ordinary words around it; other values may carry punctuation or a scheme.
    const shortest = value.startsWith('-----begin') ? 16 : 4
    for (const part of value.split(/[^\p{L}\p{N}_-]+/u)) {
      const trimmed = part.replace(/^[-_]+|[-_]+$/g, '')
      if (trimmed.length >= shortest) needles.add(trimmed)
    }
    if (value.trim() !== '') needles.add(value.trim())
  }
  const list = [...needles]
  const hidden = new Map<string, boolean>()
  return unique(
    findings.map((item) => {
      if (item.path === COMMIT_TEXT || item.path === UNKNOWN_FILE) return item
      const hide = hidden.get(item.path) ?? repeatsSecret(item.path, list)
      hidden.set(item.path, hide)
      return hide ? { ...item, path: REDACTED } : item
    })
  )
}

function unique(findings: SecretFinding[]): SecretFinding[] {
  const seen = new Set<string>()
  return findings.filter((item) => {
    const key = JSON.stringify([item.path, item.line, item.rule])
    return !seen.has(key) && seen.add(key)
  })
}

// --- Public scanners ----------------------------------------------------------------------------

type ScannedFile = Pick<PortableFile, 'path' | 'encoding' | 'content'>

function textFindings(path: string, text: string, secrets: Set<string>): SecretFinding[] {
  if (typeof text !== 'string') return [finding(path, null, 'unscannable')]
  return findHits(text, secrets).map((hit) => finding(path, hit.line, hit.rule))
}

function nameFindings(path: string, secrets: Set<string>): SecretFinding[] {
  if (typeof path !== 'string') return [finding(path, null, 'unscannable')]
  const findings = findHits(path, secrets).map((hit) => finding(path, null, hit.rule))
  if (secretFileReason(path)) findings.push(finding(path, null, 'secret-file'))
  return findings
}

function fileFindings({ path, encoding, content }: ScannedFile, secrets: Set<string>): SecretFinding[] {
  const findings = nameFindings(path, secrets)
  // `atob` would turn null into text.
  if (typeof content !== 'string' || (encoding !== 'utf8' && encoding !== 'base64')) {
    return [...findings, finding(path, null, 'unscannable')]
  }
  let text = content
  if (encoding === 'base64') {
    try {
      // One character per byte; `decoded` drops the zero bytes of UTF-16 text.
      text = atob(content)
    } catch {
      return [...findings, finding(path, null, 'unscannable')]
    }
  }
  return [...findings, ...textFindings(path, text, secrets)]
}

function commandFindings(
  path: string,
  command: string | readonly string[],
  secrets: Set<string>
): SecretFinding[] {
  const parts: readonly unknown[] = typeof command === 'string' ? [command] : command
  if (!Array.isArray(parts) || parts.some((part) => typeof part !== 'string')) {
    return [finding(path, null, 'unscannable')]
  }
  const line = parts.join(' ')
  const rules = findHits(line, secrets).map((hit) => hit.rule)
  // The stricter rule bot.json is validated with.
  if (rules.length === 0 && hasCredential(line)) {
    rules.push('secret-assignment')
    // It does not say which part is the secret, so any argument may be.
    for (const [, part = ''] of line.matchAll(/[\s=:]["']?([^\s"'=:]+)/g)) secrets.add(part)
  }
  return rules.map((rule) => finding(path, null, rule))
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const USER_INFO = /^[a-z][a-z0-9+.-]{0,30}:\/\/([^\s/?#]*)@/i

function toolUrlFindings(path: string, url: string, secrets: Set<string>): SecretFinding[] {
  const findings = commandFindings(path, url, secrets)
  if (findings.length > 0) return findings
  const found = url
    .split(/[/?&=#]/)
    .filter((part) => part.length >= 24 && looksScrambled(part) && !UUID.test(part) && !part.includes('.'))
  const userInfo = USER_INFO.exec(url)?.[1]
  if (userInfo !== undefined) found.push(userInfo)
  for (const secret of found) secrets.add(secret)
  return found.length > 0 ? [finding(path, null, 'credential-url')] : []
}

/** Scans a text file's contents. `path` is only used to report findings. */
export function scanText(path: string, text: string): SecretFinding[] {
  return report((secrets) => textFindings(path, text, secrets))
}

/** Checks a file's name and folders, not its contents. */
export function scanFileName(path: string): SecretFinding[] {
  return report((secrets) => nameFindings(path, secrets))
}

/** Checks a file's name and contents, decoding base64. */
export function scanFile(file: ScannedFile): SecretFinding[] {
  return report((secrets) => fileFindings(file, secrets))
}

/** Scan related files together: a secret found in one is then hidden in the paths of all. */
export function scanFiles(files: readonly ScannedFile[]): SecretFinding[] {
  return report((secrets) => files.flatMap((file) => fileFindings(file, secrets)))
}

/** Checks a command line, or a program with its arguments. `path` says where it is configured. */
export function scanCommand(path: string, command: string | readonly string[]): SecretFinding[] {
  return report((secrets) => commandFindings(path, command, secrets))
}

/** Checks an MCP server address, including long random parts that act as passwords. */
export function scanToolUrl(path: string, url: string): SecretFinding[] {
  return report((secrets) => toolUrlFindings(path, url, secrets))
}

export function scanTool(path: string, tool: BotTool): SecretFinding[] {
  return report((secrets) => {
    const findings = commandFindings(path, tool.name, secrets)
    if (tool.kind === 'url') findings.push(...toolUrlFindings(path, tool.url, secrets))
    else if (tool.kind === 'command') findings.push(...commandFindings(path, tool.command, secrets))
    else findings.push(finding(path, null, 'unscannable'))
    return findings
  })
}

/** Checks a Git remote. Anything but a plain HTTPS or SSH address is refused. */
export function scanRemoteUrl(path: string, url: string): SecretFinding[] {
  return report((secrets) => {
    const findings = commandFindings(path, url, secrets)
    if (findings.length > 0 || parseRepoUrl(url).ok) return findings
    const userInfo = USER_INFO.exec(url)?.[1]
    if (userInfo !== undefined) secrets.add(userInfo)
    return [finding(path, null, userInfo === undefined ? 'unscannable' : 'credential-url')]
  })
}

/** Blocks the operation when there is any finding. The message is safe to show. */
export function assertNoSecrets(findings: readonly SecretFinding[]): void {
  if (findings.length === 0) return
  // Rebuilt rather than trusted, in case a caller made its own findings.
  const places = findings.slice(0, 10).map(({ path, line, rule }) => {
    const known = Object.hasOwn(MESSAGES, rule) ? rule : 'unscannable'
    return `${safePath(path)}${typeof line === 'number' ? `:${line}` : ''} (${MESSAGES[known]})`
  })
  const more = findings.length > 10 ? `; and ${findings.length - 10} more` : ''
  throw new MenagerieError(
    'invalid_input',
    `Possible secrets were found, so nothing was saved or sent. Remove them and try again: ${places.join('; ')}${more}`
  )
}

// --- Scanning diffs -----------------------------------------------------------------------------

const FILE_HEADER =
  /^(?:index |old mode |new mode |new file mode |deleted file mode |mode |similarity index |dissimilarity index |rename |copy |--- |\+\+\+ )/

/** One file's part of a diff, and what has been seen of it. */
type Section = {
  path: string
  deleted: boolean
  /** `---` and `+++` lines. */
  oldName: boolean
  newName: boolean
  /** Hunks or a binary marker. */
  body: boolean
  headers: string[]
}

const newSection = (path: string): Section => ({
  path,
  deleted: false,
  oldName: false,
  newName: false,
  body: false,
  headers: []
})

/** Git's id for an empty file, in SHA-1 and SHA-256 repositories, or for no file at all. */
const isEmptyBlob = (id: string) =>
  id.length >= 4 &&
  (/^0+$/.test(id) ||
    'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'.startsWith(id) ||
    '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813'.startsWith(id))

/** Whether nothing is missing. Without a body, the headers must show that no content changed. */
function isComplete({ body, oldName, newName, headers }: Section): boolean {
  if (body) return true
  if (oldName || newName) return false
  const has = (pattern: RegExp) => headers.some((line) => pattern.test(line))
  const index = headers.map((line) => /^index ([0-9a-f,]+)\.\.([0-9a-f]+)(?: \d{6})?\r?$/.exec(line)).find(Boolean)
  if (index) {
    const [, before = '', after = ''] = index
    const old = before.split(',')
    return old.includes(after) || [...old, after].every(isEmptyBlob)
  }
  if (has(/^index /) || has(/^(?:new|deleted) file mode /)) return false
  if (has(/^(?:dis)?similarity index |^(?:rename|copy) /)) {
    return has(/^similarity index 100%/) && has(/^(?:rename|copy) from ./) && has(/^(?:rename|copy) to ./)
  }
  return has(/^old mode \d{6}\r?$/) && has(/^new mode \d{6}\r?$/)
}

/** Undoes Git's quoting of unusual file names, then drops the `a/` or `b/` prefix. */
function diffPath(raw: string): string {
  let path = raw.replace(/[\t\r]+$/, '')
  if (path.startsWith('"') && path.endsWith('"')) {
    // Octal escapes are UTF-8 bytes.
    const encoded = path
      .slice(1, -1)
      .replace(/%/g, '%25')
      .replace(/\\([0-3][0-7]{2})/g, (_, octal: string) => `%${parseInt(octal, 8).toString(16).padStart(2, '0')}`)
      .replace(/\\(.)/g, '$1')
    try {
      path = decodeURIComponent(encoded)
    } catch {
      path = encoded
    }
  }
  return path.replace(/^[a-z]\//, '')
}

/** The new name from `diff --git a/x b/x` or `diff --cc x`; needed when no other header has it. */
function pathFromDiffLine(line: string): string {
  const combined = /^diff --(?:cc|combined) (.*)$/.exec(line)?.[1]
  if (combined !== undefined) return diffPath(combined)
  const names = line.replace(/^diff (?:--git )?/, '').replace(/\r$/, '')
  // Unless renamed, which has its own header, both names have the same length.
  return diffPath(names.slice((names.length + 1) / 2))
}

/**
 * Scans what a diff adds: new lines, new file names and commit messages. Removed lines are left out
 * so a leaked secret can still be deleted; unchanged lines only count when a secret spans them.
 *
 * Pass every unpushed commit separately, not one combined diff, or a secret added and removed again
 * is missed even though the push publishes it:
 * `git log -p -m --text --no-color --no-ext-diff --no-textconv <remote>..HEAD`
 *
 * Binary files, and diffs that are cut short or malformed, are findings.
 */
export function scanDiff(diff: string): SecretFinding[] {
  return report((secrets) => diffFindings(diff, secrets))
}

function diffFindings(diff: string, secrets: Set<string>): SecretFinding[] {
  if (typeof diff !== 'string') return [finding(COMMIT_TEXT, null, 'unscannable')]
  const findings: SecretFinding[] = []
  const lines = diff.replace(/\x1b\[[0-9;]*[mK]/g, '').split('\n')
  // The last line's own line break, not another line.
  if (lines.at(-1) === '') lines.pop()

  /** null outside a file's part of the diff. */
  let file: Section | null = null
  // Everything that is not part of a file, such as commit messages, with its line in the diff.
  let prose: { text: string; line: number }[] = []

  const endProse = () => {
    for (const hit of findHits(prose.map((entry) => entry.text).join('\n'), secrets)) {
      findings.push(finding(COMMIT_TEXT, prose[hit.line - 1]?.line ?? null, hit.rule))
    }
    prose = []
  }
  const endFile = () => {
    if (file && !isComplete(file)) findings.push(finding(file.path, null, 'unscannable'))
    if (file && !file.deleted) findings.push(...nameFindings(file.path, secrets))
    file = null
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const hunk = /^(@@+) ((?:-\d+(?:,\d+)? )+)\+(\d+)(?:,(\d+))? (@@+)(?=\s|$)/.exec(line)
    if (hunk) {
      const [, , oldRanges = '', newStart = '1', newCount = '1'] = hunk
      const oldLeft = oldRanges.trim().split(' ').map((range) => Number(range.split(',')[1] ?? 1))
      let newLeft = Number(newCount)
      const parents = oldLeft.length
      const path = file?.path ?? UNKNOWN_FILE
      if (file) file.body = true
      const text: string[] = []
      const added: boolean[] = []
      let broken = hunk[1]?.length !== parents + 1 || hunk[5] !== hunk[1]
      while (!broken && (newLeft > 0 || oldLeft.some((left) => left > 0))) {
        const next = lines[i + 1]
        if (next === undefined) {
          broken = true
          break
        }
        i++
        if (next.startsWith('\\')) continue
        // Some tools strip the trailing space of an empty unchanged line.
        const marks = next.trim() === '' ? ' '.repeat(parents) : next.slice(0, parents)
        if (marks.length < parents || !/^[-+ ]+$/.test(marks)) {
          broken = true
          i--
          break
        }
        const removed = marks.includes('-')
        for (let p = 0; p < parents; p++) {
          if (marks[p] === (removed ? '-' : ' ')) oldLeft[p] = (oldLeft[p] ?? 0) - 1
        }
        if (removed) continue
        newLeft--
        text.push(next.slice(parents))
        added.push(marks.includes('+'))
      }
      if (broken || newLeft < 0 || oldLeft.some((left) => left < 0)) {
        findings.push(finding(path, null, 'unscannable'))
      }
      for (const hit of findHits(text.join('\n'), secrets)) {
        const at = added.indexOf(true, hit.line - 1)
        if (at >= 0 && at < hit.endLine) {
          findings.push(finding(path, Number(newStart) + at, hit.rule))
        }
      }
      continue
    }
    if (line.startsWith('diff --git ') || /^diff --(?:cc|combined) /.test(line)) {
      endProse()
      endFile()
      file = newSection(pathFromDiffLine(line))
      continue
    }
    if (/^(?:Binary files .* differ|GIT binary patch)\r?$/.test(line)) {
      if (file) file.body = true
      const deleted = file?.deleted || / and \/dev\/null differ\r?$/.test(line)
      if (!deleted) findings.push(finding(file?.path ?? UNKNOWN_FILE, null, 'unscannable'))
      continue
    }
    // A diff without `diff --git` lines starts each file here.
    if (line.startsWith('--- ') && (file ? file.oldName || file.body : /^\+\+\+ |^$/.test(lines[i + 1] ?? ''))) {
      endProse()
      endFile()
      file = newSection(diffPath(line.slice(4)))
    }
    if (line.startsWith('+++ ') && (!file || file.newName || file.body)) {
      endProse()
      endFile()
      file = newSection(UNKNOWN_FILE)
    }
    if (file && FILE_HEADER.test(line)) {
      const section: Section = file
      section.headers.push(line)
      if (line.startsWith('--- ')) section.oldName = true
      if (line.startsWith('+++ ')) section.newName = true
      if (/^(?:deleted file mode |\+\+\+ \/dev\/null\s*$)/.test(line)) section.deleted = true
      else if (line.startsWith('+++ ')) section.path = diffPath(line.slice(4))
      // Unlike `+++`, these have no `b/` in front.
      const renamed = /^(?:rename|copy) to (.+)$/.exec(line)?.[1]
      if (renamed !== undefined) section.path = diffPath(renamed.startsWith('"') ? `"b/${renamed.slice(1)}` : `b/${renamed}`)
      continue
    }
    // A header that was cut short or is not understood.
    if (/^(?:diff --|@@)/.test(line) || (file && line.startsWith('@'))) findings.push(finding(UNKNOWN_FILE, null, 'unscannable'))
    if (line.trim() !== '') endFile()
    prose.push({ text: line, line: i + 1 })
  }
  endProse()
  endFile()
  return findings
}
