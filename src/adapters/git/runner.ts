// Runs `git` and `gh`: an argument list and never a shell, no prompts, and nothing the program
// printed in any error. Output is complete or the call rejects, so a scanner never sees part of it.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { MenagerieError } from '../../core/model.ts'
import type { Clock, GitResult, GitRunner, RunOptions } from '../../core/ports.ts'
import { checkRepoVisibility } from '../../security/visibility.ts'
import type { CommandRunner } from '../../security/visibility.ts'

export type ExecRequest = Parameters<CommandRunner['run']>[0] & {
  /** Sent to standard input, which is closed otherwise. */
  input?: string | Buffer
}
export type ExecResult = { exitCode: number; stdout: Buffer; stderr: string }

export interface ProcessRunner extends CommandRunner {
  /** `run`, but with input, and output as the exact bytes. */
  exec(request: ExecRequest, options: RunOptions): Promise<ExecResult>
}

const WINDOWS = process.platform === 'win32'
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024
const KILL_AFTER_MS = 2_000

/**
 * Other inherited GIT_ variables are dropped. GIT_DIR, GIT_INDEX_FILE and the like would point
 * commands at whichever repository Orca was started from.
 */
const KEPT_GIT_VARIABLE =
  /^GIT_(?:SSH|SSH_COMMAND|SSH_VARIANT|SSL_.+|PROXY_.+|HTTP_.+|EXEC_PATH|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM)$/i

const DEFAULTS = {
  GCM_INTERACTIVE: 'never',
  // Set but empty stops Git from falling back to SSH_ASKPASS.
  GIT_ASKPASS: '',
  SSH_ASKPASS_REQUIRE: 'never',
  // Looking at a repository must not refresh its index.
  GIT_OPTIONAL_LOCKS: '0',
  // Callers match some messages in English.
  LC_ALL: 'C',
  LANGUAGE: null
} as const

function childEnv(overrides: ExecRequest['env']): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && (!/^GIT_/i.test(name) || KEPT_GIT_VARIABLE.test(name))) env[name] = value
  }
  const changes = { ...DEFAULTS, ...overrides, GIT_TERMINAL_PROMPT: '0' }
  for (const [name, value] of Object.entries(changes)) {
    // Windows ignores the case of variable names, but this copy does not.
    for (const key of WINDOWS ? Object.keys(env) : []) {
      if (key.toUpperCase() === name.toUpperCase()) delete env[key]
    }
    if (value === null) delete env[name]
    else env[name] = value
  }
  return env
}

/** Also stops the helpers Git starts, such as `git-remote-https` and `ssh`. */
function kill(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (child.pid === undefined) return
  if (WINDOWS) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on(
      'error',
      () => child.kill()
    )
    return
  }
  try {
    process.kill(-child.pid, signal)
  } catch {
    child.kill(signal)
  }
}

export function createProcessRunner({ maxOutputBytes = MAX_OUTPUT_BYTES } = {}): ProcessRunner {
  function exec(request: ExecRequest, { signal, onSpawn }: RunOptions): Promise<ExecResult> {
    const { command, args, env, cwd, timeoutMs, input } = request
    const program = command === 'git' ? 'Git' : 'The GitHub CLI'
    const cancelled = () => new MenagerieError('cancelled', 'Cancelled.')
    const notStarted = () =>
      new MenagerieError('git_failed', `${program} could not be started. Check that it is installed.`)

    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(cancelled())
      let child: ChildProcess
      try {
        child = spawn(command, [...args], {
          cwd: cwd ?? undefined,
          env: childEnv(env),
          shell: false,
          windowsHide: true,
          // Its own process group, so `kill` reaches helpers, and no terminal to prompt on.
          detached: !WINDOWS,
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
        })
      } catch {
        return reject(notStarted())
      }

      let failure: MenagerieError | null = null
      let killTimer: ReturnType<typeof setTimeout> | undefined
      const stop = (error: MenagerieError) => {
        if (failure) return
        failure = error
        kill(child, 'SIGTERM')
        killTimer = setTimeout(() => {
          kill(child, 'SIGKILL')
          // A helper that got away can keep these open.
          child.stdout?.destroy()
          child.stderr?.destroy()
        }, KILL_AFTER_MS)
      }
      const onAbort = () => stop(cancelled())
      const timer = setTimeout(
        () => stop(new MenagerieError('timeout', `${program} took too long, so it was stopped.`, true)),
        timeoutMs
      )
      const cleanUp = () => {
        clearTimeout(timer)
        clearTimeout(killTimer)
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const collect = (stream: NodeJS.ReadableStream | null) => {
        const chunks: Buffer[] = []
        let size = 0
        stream?.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size <= maxOutputBytes) chunks.push(chunk)
          else stop(new MenagerieError('git_failed', `${program} sent more data than Menagerie can check.`))
        })
        return () => Buffer.concat(chunks)
      }
      const stdout = collect(child.stdout)
      const stderr = collect(child.stderr)

      child.on('error', () => {
        // Also sent when a signal could not be delivered; `close` still follows then.
        if (child.pid !== undefined) return
        cleanUp()
        reject(notStarted())
      })
      child.on('close', (exitCode) => {
        cleanUp()
        if (failure) reject(failure)
        else if (exitCode === null) reject(new MenagerieError('git_failed', `${program} stopped unexpectedly.`, true))
        else resolve({ exitCode, stdout: stdout(), stderr: stderr().toString('utf8') })
      })
      // The program may exit without reading everything; its exit code tells.
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)

      if (child.pid !== undefined && onSpawn) {
        try {
          onSpawn(child.pid)
        } catch {
          stop(new MenagerieError('internal', `${program} could not be tracked, so it was stopped.`))
        }
      }
    })
  }

  return {
    exec,
    async run(request, options): Promise<GitResult> {
      const { exitCode, stdout, stderr } = await exec(request, options)
      return { exitCode, stdout: stdout.toString('utf8'), stderr }
    }
  }
}

export function createGitRunner(deps: { runner: CommandRunner; clock: Clock }): GitRunner {
  return {
    run: (request, options) => deps.runner.run({ ...request, command: 'git', env: {} }, options),
    checkVisibility: (repoUrl, options) => checkRepoVisibility(repoUrl, deps, options)
  }
}

/** `action` completes "Could not ...". Says what kind of problem it was, never what Git printed. */
export function gitFailure(action: string, stderr: string): MenagerieError {
  if (/could not resolve|timed out|connection (?:refused|reset|closed)|failed to connect|unreachable/i.test(stderr)) {
    return new MenagerieError('git_failed', `Could not ${action}. Check your connection and try again.`, true)
  }
  if (/authentication failed|could not read (?:username|password)|permission denied|repository not found|host key verification failed|returned error: 40[134]/i.test(stderr)) {
    return new MenagerieError(
      'git_failed',
      `Could not ${action}. Check that the repository exists and that Git on this computer can sign in to it.`
    )
  }
  return new MenagerieError('git_failed', `Could not ${action}.`)
}
