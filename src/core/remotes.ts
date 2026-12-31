// Pure Git remote URL normalization, validation, equivalence, and PR URL derivation.
// Runs on both Node and Bun: no `orca` or `node:*` imports here.
import { hasCredential, parseRepoUrl } from './model.ts'
import type { ValidationResult } from './model.ts'

export type ParsedRemote = {
  protocol: 'https' | 'ssh'
  host: string
  /** Non-default port, or null when omitted or using the protocol's default (443 / 22). */
  port: number | null
  /** SSH username (e.g. "git"), or null for HTTPS or omitted SSH user. */
  user: string | null
  /** Normalized repository path without leading/trailing `/` or trailing `.git`. */
  path: string
  /** Path segments preserving original casing from the URL. */
  segments: string[]
  /** Case-folded comparison key (`<host>[:<port>]/<lower-path>`). */
  canonicalKey: string
}

const HOST = '[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?'
const REPO_PATH = '[A-Za-z0-9._~%+-]+(?:/[A-Za-z0-9._~%+-]+)*/?'
const HTTPS_CAPTURE = new RegExp(`^https://(${HOST})(?::(\\d{1,5}))?/(${REPO_PATH})$`)
const SSH_CAPTURE = new RegExp(
  `^ssh://(?:([A-Za-z0-9_][A-Za-z0-9._-]*)@)?(${HOST})(?::(\\d{1,5}))?/(${REPO_PATH})$`
)
const SCP_CAPTURE = new RegExp(`^([A-Za-z0-9_][A-Za-z0-9._-]*)@(${HOST}):/?(${REPO_PATH})$`)

const GIT_BRANCH =
  /^(?![-/.])(?!.*(?:\.\.|\/\/|\/\.|@\{|\.lock(?:\/|$)))[^\s\p{Cc}\p{Surrogate}~^:?*[\\]+(?<![/.])$/u

function invalid(message: string): ValidationResult<ParsedRemote> {
  return { ok: false, issues: [{ path: '$', message }] }
}

function parsePort(rawPort: string | undefined, defaultPort: number): { ok: true; port: number | null } | { ok: false } {
  if (rawPort === undefined) return { ok: true, port: null }
  const port = Number(rawPort)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return { ok: false }
  return { ok: true, port: port === defaultPort ? null : port }
}

/**
 * Validates and normalizes an HTTPS or SSH Git remote URL.
 * Rejects credential-bearing URLs, non-HTTPS/SSH transports, unsafe paths, and invalid ports.
 */
export function parseRemote(url: string): ValidationResult<ParsedRemote> {
  const baseCheck = parseRepoUrl(url)
  if (!baseCheck.ok) return baseCheck
  if (hasCredential(url)) return invalid('must not contain a credential')

  let protocol: 'https' | 'ssh'
  let user: string | null = null
  let rawHost: string
  let rawPort: string | undefined
  let rawPath: string

  const httpsMatch = HTTPS_CAPTURE.exec(url)
  if (httpsMatch) {
    protocol = 'https'
    rawHost = httpsMatch[1]!
    rawPort = httpsMatch[2]
    rawPath = httpsMatch[3]!
  } else {
    const sshMatch = SSH_CAPTURE.exec(url)
    if (sshMatch) {
      protocol = 'ssh'
      user = sshMatch[1] ?? null
      rawHost = sshMatch[2]!
      rawPort = sshMatch[3]
      rawPath = sshMatch[4]!
    } else {
      const scpMatch = SCP_CAPTURE.exec(url)
      if (!scpMatch) {
        return invalid('must be an https:// or SSH repository URL without a password, token or query')
      }
      protocol = 'ssh'
      user = scpMatch[1]!
      rawHost = scpMatch[2]!
      rawPort = undefined
      rawPath = scpMatch[3]!
    }
  }

  const parsedPort = parsePort(rawPort, protocol === 'https' ? 443 : 22)
  if (!parsedPort.ok) return invalid('has an invalid port number')

  let normalizedPath = rawPath.replace(/^\/+/, '').replace(/\/+$/, '')
  if (normalizedPath === '' || /(?:^|\/)\.git$/i.test(normalizedPath)) {
    return invalid('has an unsafe repository path')
  }
  if (/\.git$/i.test(normalizedPath)) {
    normalizedPath = normalizedPath.slice(0, -4)
  }
  if (normalizedPath === '' || normalizedPath.endsWith('/')) {
    return invalid('has an unsafe repository path')
  }

  const segments = normalizedPath.split('/')
  if (
    segments.some(
      (segment) =>
        segment === '' || segment === '.' || segment === '..' || /^\.git$/i.test(segment)
    )
  ) {
    return invalid('has an unsafe repository path')
  }

  const host = rawHost.toLowerCase()
  const port = parsedPort.port
  const canonicalKey = `${host}${port !== null ? `:${port}` : ''}/${normalizedPath.toLowerCase()}`

  return {
    ok: true,
    value: {
      protocol,
      host,
      port,
      user,
      path: normalizedPath,
      segments,
      canonicalKey
    }
  }
}

/**
 * Returns the canonical comparison key (`<host>[:<port>]/<lower-path>`) for a valid remote URL,
 * or `null` if the URL is invalid or contains credentials.
 */
export function canonicalRemoteKey(url: string): string | null {
  const parsed = parseRemote(url)
  return parsed.ok ? parsed.value.canonicalKey : null
}

/**
 * Returns true when two Git remote URLs are both valid (credential-free) and refer to the same
 * repository across HTTPS/SSH, host/path casing, optional `.git` suffix, and default ports.
 */
export function remotesEqual(a: string, b: string): boolean {
  const keyA = canonicalRemoteKey(a)
  const keyB = canonicalRemoteKey(b)
  return keyA !== null && keyB !== null && keyA === keyB
}

/**
 * Derives a GitHub web PR creation URL (`https://github.com/<owner>/<repo>/pull/new/<branch>`),
 * or `null` when the remote is not on `github.com` (standard port, two-segment owner/repo) or
 * either argument is invalid.
 */
export function githubPullRequestUrl(repoUrl: string, branch: string): string | null {
  const parsed = parseRemote(repoUrl)
  if (!parsed.ok) return null
  if (parsed.value.host !== 'github.com' || parsed.value.port !== null) return null
  if (parsed.value.segments.length !== 2) return null
  if (branch.length === 0 || branch.length > 200 || branch === 'HEAD' || !GIT_BRANCH.test(branch)) {
    return null
  }
  const [owner, repo] = parsed.value.segments as [string, string]
  const encodedBranch = branch
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/new/${encodedBranch}`
}
