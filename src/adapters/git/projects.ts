// What restoring a project needs: cloning into a new folder, and looking at one that exists.
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { MenagerieError, parseRepoUrl } from '../../core/model.ts'
import type { RunOptions } from '../../core/ports.ts'
import { gitFailure } from './runner.ts'
import type { ProcessRunner } from './runner.ts'

const CLONE_TIMEOUT_MS = 30 * 60_000
const INSPECT_TIMEOUT_MS = 60_000

export type CheckoutInfo =
  | { kind: 'absent' }
  /** Something is there, but it is not the top folder of a Git checkout. */
  | { kind: 'not-a-checkout' }
  | {
      kind: 'checkout'
      /** Without any user name or token. null when there is no `origin`, or it is not HTTPS or SSH. */
      originUrl: string | null
      /** Changed, staged or untracked files. */
      dirty: boolean
    }

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined

function assertFullPath(path: string): void {
  if (!isAbsolute(path)) throw new MenagerieError('invalid_input', 'The project folder must be a full path.')
}

/** Clones beside `destination` and then renames, so a stopped clone never looks like a project. */
export async function cloneProject(
  runner: ProcessRunner,
  { repoUrl, destination }: { repoUrl: string; destination: string },
  options: RunOptions
): Promise<void> {
  assertFullPath(destination)
  if (!parseRepoUrl(repoUrl).ok) {
    throw new MenagerieError('invalid_input', 'This is not a repository address Menagerie accepts.')
  }
  const assertAbsent = () => {
    if (exists(destination)) throw new MenagerieError('conflict', 'The project folder already exists.')
  }
  const parent = dirname(destination)
  const partial = join(parent, `.${basename(destination)}.menagerie-${randomUUID()}`)
  try {
    assertAbsent()
    await mkdir(parent, { recursive: true })
    const { exitCode, stderr } = await runner.exec(
      {
        command: 'git',
        args: ['clone', '--quiet', '--no-recurse-submodules', '--', repoUrl, partial],
        env: {},
        cwd: parent,
        timeoutMs: CLONE_TIMEOUT_MS
      },
      options
    )
    if (exitCode !== 0) throw gitFailure('clone the project', stderr)
    assertAbsent()
    await rename(partial, destination)
  } catch (error) {
    await rm(partial, { recursive: true, force: true }).catch(() => {})
    if (error instanceof MenagerieError) throw error
    throw new MenagerieError('io_failed', 'Could not create the project folder.')
  }
}

function plainOrigin(url: string): string | null {
  const plain = url.replace(/^(https:\/\/)[^/@]*@/i, '$1')
  return parseRepoUrl(plain).ok ? plain : null
}

/** Reads a folder of the user's without changing anything in it, not even Git's index. */
export async function inspectCheckout(
  runner: ProcessRunner,
  path: string,
  options: RunOptions
): Promise<CheckoutInfo> {
  assertFullPath(path)
  let folder: string
  try {
    if (!exists(path)) return { kind: 'absent' }
    folder = realpathSync(path)
    // A worktree has a `.git` file instead of a folder.
    if (!exists(join(folder, '.git'))) return { kind: 'not-a-checkout' }
  } catch {
    throw new MenagerieError('io_failed', 'Could not look at the project folder.')
  }
  const git = (args: string[]) =>
    runner.exec(
      {
        command: 'git',
        // The folder's own settings must not start a program just because it was looked at.
        args: ['-c', 'core.fsmonitor=false', ...args],
        // A broken `.git` must not lead to a repository further up.
        env: { GIT_CEILING_DIRECTORIES: dirname(folder) },
        cwd: folder,
        timeoutMs: INSPECT_TIMEOUT_MS
      },
      options
    )
  const inside = await git(['rev-parse', '--is-inside-work-tree'])
  if (inside.exitCode !== 0 || inside.stdout.toString('utf8').trim() !== 'true') return { kind: 'not-a-checkout' }
  const origin = await git(['config', '--get', 'remote.origin.url'])
  const status = await git(['status', '--porcelain', '-z', '--untracked-files=normal'])
  if (status.exitCode !== 0) throw gitFailure('check the project folder', status.stderr)
  return {
    kind: 'checkout',
    originUrl: origin.exitCode === 0 ? plainOrigin(origin.stdout.toString('utf8').trim()) : null,
    dirty: status.stdout.length > 0
  }
}
