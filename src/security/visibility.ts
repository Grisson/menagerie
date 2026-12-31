// Finds out whether a repository is public, and decides whether private files may be pushed to it.
// Commands run through an injected runner; results never quote command output or the URL.
import { parseRepoUrl } from '../core/model.ts'
import type { ErrorCode, RepoVisibilityResult } from '../core/model.ts'
import type { Clock, GitResult, RunOptions } from '../core/ports.ts'

/**
 * `GitRunner.run` for `gh` as well, with control over the environment. Same contract: an argument
 * list and never a shell; resolves for any exit code; rejects when the program cannot start, times
 * out or is cancelled.
 */
export interface CommandRunner {
  run(
    request: {
      command: 'git' | 'gh'
      args: readonly string[]
      /** Applied over the inherited environment; null removes a variable. */
      env: Readonly<Record<string, string | null>>
      cwd: string | null
      timeoutMs: number
    },
    options: RunOptions
  ): Promise<GitResult>
}

export type RepoVisibilityReport = {
  result: RepoVisibilityResult
  /** GitHub itself said the repository is private. False also means "could not ask". */
  confirmedPrivate: boolean
}

const GIT_TIMEOUT_MS = 20_000
const GH_TIMEOUT_MS = 10_000

// Everything that could sign Git in, or send it to another address, is turned off: a signed-in read
// would say nothing about what strangers can see.
const ANONYMOUS_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  // Set but empty stops Git from falling back to SSH_ASKPASS.
  GIT_ASKPASS: '',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_PARAMETERS: null,
  GIT_CONFIG_COUNT: null,
  // Ignores the settings of any repository the command happens to run in.
  GIT_DIR: '/dev/null',
  // curl reads .netrc from here.
  HOME: '/dev/null',
  USERPROFILE: '/dev/null',
  // The messages below are matched in English.
  LC_ALL: 'C',
  LANGUAGE: null
} as const

/** The address strangers would use: HTTPS even when the user connects over SSH. */
function anonymousUrl(repoUrl: string): string | null {
  if (!parseRepoUrl(repoUrl).ok) return null
  if (repoUrl.startsWith('https://')) return repoUrl
  const [, host, path] =
    /^ssh:\/\/(?:[^@/]+@)?([^:/]+)(?::\d+)?\/(.+)$/.exec(repoUrl) ??
    /^[^@/]+@([^:/]+):\/?(.+)$/.exec(repoUrl) ??
    []
  if (host === undefined || path === undefined) return null
  // GitHub's address for SSH over the HTTPS port does not serve HTTPS.
  return `https://${host.toLowerCase() === 'ssh.github.com' ? 'github.com' : host}/${path}`
}

const githubRepo = (url: string) =>
  /^https:\/\/(?:www\.)?github\.com(?::443)?\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url)?.[1] ?? null

const NETWORK_ERROR = /could not resolve|timed out|connection (?:refused|reset)|failed to connect|from proxy|CONNECT tunnel/i

/**
 * True only when this repository's own server asked for a sign-in: Git tried to prompt for it, or
 * got a 401. A 403 proves nothing, as firewalls, proxies and rate limits send it for public
 * repositories too. A sign-in wanted by some other host, such as a proxy, does not count either.
 */
function askedToSignIn(stderr: string, url: string): boolean {
  // `remote:` lines are written by the server.
  const lines = stderr.split(/[\r\n]+/).filter((line) => !/^\s*remote:/i.test(line))
  if (lines.some((line) => /\b403\b/.test(line.replace(/'[^']*'/g, '')))) return false
  const host = url.split('/')[2]?.toLowerCase()
  return lines.some((line) => {
    const asked =
      /could not read (?:Username|Password) for 'https:\/\/([^/']+)/i.exec(line) ??
      /Authentication failed for 'https:\/\/([^/']+)/i.exec(line) ??
      /unable to access 'https:\/\/([^/']+)[^']*': The requested URL returned error: 401\b/i.exec(line)
    return asked?.[1]?.toLowerCase() === host
  })
}

async function readAnonymously(
  runner: CommandRunner,
  url: string,
  options: RunOptions
): Promise<Omit<RepoVisibilityResult, 'checkedAt'>> {
  try {
    const { exitCode, stderr } = await runner.run(
      {
        command: 'git',
        args: ['-c', 'credential.helper=', '-c', 'core.askPass=', 'ls-remote', '--', url, 'HEAD'],
        env: ANONYMOUS_ENV,
        cwd: null,
        timeoutMs: GIT_TIMEOUT_MS
      },
      options
    )
    if (exitCode === 0) {
      return { visibility: 'public', detail: 'Anyone can read this repository without signing in.' }
    }
    if (!NETWORK_ERROR.test(stderr) && askedToSignIn(stderr, url)) {
      return {
        visibility: 'auth_required',
        detail: 'Reading this repository needs a sign-in, so it is private or does not exist.'
      }
    }
  } catch {
    // The error can quote the command, so it is not passed on.
  }
  return {
    visibility: 'unknown',
    detail: 'Could not check who can read this repository. Check the address and your connection.'
  }
}

/** Asks GitHub through `gh`. null when it is missing, signed out, or gives no clear answer. */
async function askGitHub(
  runner: CommandRunner,
  repo: string,
  options: RunOptions
): Promise<'public' | 'private' | null> {
  try {
    const { exitCode, stdout } = await runner.run(
      {
        command: 'gh',
        args: ['repo', 'view', repo, '--json', 'visibility,isPrivate'],
        env: { GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
        cwd: null,
        timeoutMs: GH_TIMEOUT_MS
      },
      options
    )
    if (exitCode !== 0) return null
    const answer = JSON.parse(stdout) as { visibility?: unknown; isPrivate?: unknown } | null
    const visibility = String(answer?.visibility).toUpperCase()
    if (answer?.isPrivate === false || visibility === 'PUBLIC') return 'public'
    // INTERNAL repositories are open to a whole company, so the user still has to confirm those.
    return answer?.isPrivate === true && visibility === 'PRIVATE' ? 'private' : null
  } catch {
    return null
  }
}

/** Never rejects: anything that goes wrong is `unknown`. */
export async function inspectRepoVisibility(
  repoUrl: string,
  deps: { runner: CommandRunner; clock: Clock },
  options: RunOptions
): Promise<RepoVisibilityReport> {
  const report = (
    result: Omit<RepoVisibilityResult, 'checkedAt'>,
    confirmedPrivate = false
  ): RepoVisibilityReport => ({
    result: { ...result, checkedAt: deps.clock.now() },
    confirmedPrivate
  })
  const url = anonymousUrl(repoUrl)
  if (url === null) {
    return report({ visibility: 'unknown', detail: 'This is not a repository address Menagerie accepts.' })
  }
  const anonymous = await readAnonymously(deps.runner, url, options)
  const repo = githubRepo(url)
  if (anonymous.visibility === 'public' || repo === null) return report(anonymous)
  const answer = await askGitHub(deps.runner, repo, options)
  if (answer === 'public') {
    return report({ visibility: 'public', detail: 'GitHub says this repository is public.' })
  }
  return report(anonymous, answer === 'private')
}

/** For `GitRunner.checkVisibility`. */
export async function checkRepoVisibility(
  repoUrl: string,
  deps: { runner: CommandRunner; clock: Clock },
  options: RunOptions
): Promise<RepoVisibilityResult> {
  return (await inspectRepoVisibility(repoUrl, deps, options)).result
}

export type PushPolicyDecision =
  | { decision: 'allow'; code: null; message: string }
  /** Ask the user whether the repository is private, then evaluate again with their answer. */
  | { decision: 'confirm'; code: null; message: string }
  | { decision: 'refuse'; code: ErrorCode; message: string }

/** Whether private files may be pushed. A user's confirmation never overrides a refusal. */
export function evaluatePrivatePushPolicy(
  { result, confirmedPrivate }: RepoVisibilityReport,
  userConfirmedPrivate: boolean
): PushPolicyDecision {
  switch (result.visibility) {
    case 'public':
      return {
        decision: 'refuse',
        code: 'repo_public',
        message: 'This repository is public. Make it private, or choose a private one.'
      }
    case 'auth_required':
      return confirmedPrivate === true || userConfirmedPrivate === true
        ? { decision: 'allow', code: null, message: 'This repository is private.' }
        : {
            decision: 'confirm',
            code: null,
            message:
              'Strangers cannot read this repository, but Menagerie could not confirm that it is private. Check its settings, then confirm.'
          }
    default:
      return {
        decision: 'refuse',
        code: 'repo_visibility_unknown',
        message:
          'Menagerie could not check whether this repository is private, so nothing was pushed. Check your connection and try again.'
      }
  }
}
