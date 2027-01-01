import { lstatSync, realpathSync, renameSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { MenagerieError } from '../../core/model.ts'
import type { GitRunner } from '../../core/ports.ts'
import { canonicalRemoteKey, remotesEqual } from '../../core/remotes.ts'
import type { BackupFolderStatus } from '../../protocol.ts'
import { UNTRACKED } from './repo.ts'
import { gitFailure } from './runner.ts'

type Folder = { targetPath: string; runner: GitRunner; sourceMirrorPath?: string | null }
type Inspect = Folder & { expectedRepoUrl: string; expectedBranch: string; expectedHeadCommit: string | null }
type Update = Folder & { repoUrl: string; branch: string; emptyMirror?: boolean }

const settings = [
  'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'gc.auto=0', 'maintenance.auto=false',
  'submodule.recurse=false', 'merge.autostash=false', 'fetch.writeCommitGraph=false'
].flatMap(value => ['-c', value])

function git(runner: GitRunner, cwd: string, ...args: string[]) {
  // Even local reads can download missing objects in a partial clone.
  const transport = ['clone', 'fetch', 'ls-remote'].includes(args[0]!) ? [] : ['-c', 'protocol.allow=never']
  return runner.run({
    cwd, args: ['--no-optional-locks', '--no-replace-objects', ...settings, ...transport, ...args], timeoutMs: 300_000
  }, UNTRACKED)
}

async function must(runner: GitRunner, cwd: string, ...args: string[]) {
  const result = await git(runner, cwd, ...args)
  if (result.exitCode) throw gitFailure('update the backup folder', result.stderr)
  return result.stdout.trimEnd()
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

// A link such as .git/FETCH_HEAD would redirect a write outside this checkout.
async function hasLink(folder: string): Promise<boolean> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || (entry.isDirectory() && await hasLink(join(folder, entry.name)))) return true
  }
  return false
}

// Check components from the root down, including dangling links.
function location(path: string): 'missing' | 'directory' | 'conflict' {
  if (!isAbsolute(path) || path.split(/[\\/]/).includes('..')) return 'conflict'
  const parts = []
  for (let p = resolve(path); dirname(p) !== p; p = dirname(p)) parts.unshift(p)
  for (const part of parts) {
    const info = stat(part)
    if (!info) return 'missing'
    if (!info.isDirectory()) return 'conflict'
  }
  return parts.length ? 'directory' : 'conflict'
}

const conflict = (path: string, detail: string): BackupFolderStatus => ({ path, state: 'conflict', detail })
const diverged = (path: string): BackupFolderStatus => ({
  path, state: 'diverged', detail: 'A fast-forward could not be confirmed. Check the local and remote commits before updating.'
})
const synced = (path: string): BackupFolderStatus => ({
  path, state: 'up_to_date', detail: 'The backup folder is up to date.'
})
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

async function check({ targetPath: path, runner }: Folder, url: string, branch: string): Promise<BackupFolderStatus | string> {
  const kind = location(path)
  if (kind === 'conflict') return conflict(path, 'Choose a full folder path without files or links in the way.')
  if (kind === 'missing') return { path, state: 'not_created', detail: 'The backup folder has not been created yet.' }
  const run = (...args: string[]) => git(runner, path, ...args)
  const metadata = join(path, '.git')
  if (!stat(metadata)?.isDirectory()) return conflict(path, 'This folder is not a standalone Git checkout.')
  if (await hasLink(metadata) || stat(join(metadata, 'commondir'))) {
    return conflict(path, 'This checkout may store Git data outside the backup folder.')
  }
  const root = await run('rev-parse', '--show-toplevel')
  if (root.exitCode || relative(realpathSync.native(root.stdout.trimEnd()), realpathSync.native(path)) !== '') {
    return conflict(path, 'This folder is not the root of a Git checkout.')
  }
  const origin = await run('config', '--get-all', 'remote.origin.url')
  if (origin.exitCode || !remotesEqual(origin.stdout.trimEnd(), url)) {
    return conflict(path, 'The origin of this folder does not match the backup repository.')
  }
  const operations = ['MERGE_HEAD', 'REBASE_HEAD', 'rebase-apply', 'rebase-merge', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer']
  const dirty: BackupFolderStatus = {
    path, state: 'dirty',
    detail: 'Your edits are untouched. Finish any Git operation, then use git commit and git push to include your edits in backups.'
  }
  if (operations.some(name => stat(join(metadata, name)))) return dirty
  const ref = await run('symbolic-ref', '--quiet', 'HEAD')
  if (ref.exitCode || ref.stdout.trimEnd() !== 'refs/heads/' + branch) {
    return conflict(path, 'Switch this folder to the backup branch before updating.')
  }
  const status = await run('status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none')
  if (status.exitCode) return conflict(path, 'Git could not check this folder for changes.')
  if (status.stdout) return dirty
  // Git status may skip edits to assume-unchanged or skip-worktree entries.
  const tracked = await run('ls-files', '-v', '-z')
  if (tracked.exitCode || /(?:^|\0)[a-zS] /.test(tracked.stdout)) {
    return conflict(path, 'Git may be hiding changes in this folder. Check the tracked files before updating.')
  }
  const head = await run('rev-parse', '--verify', 'HEAD')
  // Only accept an unborn branch in a clone we made before the first Save.
  if (head.exitCode && !tracked.stdout && (await run('config', '--local', '--get',
    'menagerie.emptyBranch')).stdout.trimEnd() === branch &&
    (await run('show-ref', '--verify', '--quiet', 'refs/heads/' + branch)).exitCode === 1) return ''
  if (head.exitCode || !commit.test(head.stdout.trimEnd())) return conflict(path, 'This folder has no readable commit.')
  return head.stdout.trimEnd()
}

async function ancestor(runner: GitRunner, path: string, head: string, tip: string) {
  return (await git(runner, path, 'merge-base', '--is-ancestor', head, tip)).exitCode === 0
}

/** Consult the managed mirror for new tips. Unprovable ancestry counts as diverged. */
export async function inspectBackupFolder(input: Inspect): Promise<BackupFolderStatus> {
  const { runner, targetPath: path, expectedHeadCommit: tip } = input
  const head = await check(input, input.expectedRepoUrl, input.expectedBranch)
  if (typeof head !== 'string') return head
  if (!head) return tip ? { path, state: 'behind', detail: 'The first backup is ready.' } : synced(path)
  if (head === tip) return synced(path)
  if (!tip || !commit.test(tip)) return diverged(path)
  const mirror = input.sourceMirrorPath
  if (!(mirror && stat(mirror)?.isDirectory() && await ancestor(runner, mirror, head, tip)) &&
      !await ancestor(runner, path, head, tip)) return diverged(path)
  return { path, state: 'behind', detail: 'The backup folder can be fast-forwarded.' }
}

async function clone({ targetPath: path, runner, branch, repoUrl, sourceMirrorPath, emptyMirror }: Update) {
  const parent = dirname(path)
  await mkdir(parent, { recursive: true })
  const changed = conflict(path, 'The backup folder appeared during setup. It was left alone.')
  if (location(path) !== 'missing') return changed
  const temp = await mkdtemp(join(parent, '.menagerie-clone-'))
  let moved = false
  try {
    await must(runner, parent, 'clone', '--template=', '--no-local', '--single-branch',
      ...(emptyMirror ? [] : ['--branch', branch]), '--no-recurse-submodules', '--', sourceMirrorPath ?? repoUrl, temp)
    if (emptyMirror) {
      await must(runner, temp, 'symbolic-ref', 'HEAD', 'refs/heads/' + branch)
      await must(runner, temp, 'config', 'menagerie.emptyBranch', branch)
    }
    if (sourceMirrorPath) await must(runner, temp, 'remote', 'set-url', 'origin', repoUrl)
    const head = await check({ runner, targetPath: temp }, repoUrl, branch)
    if (typeof head !== 'string') return conflict(path, 'Git could not prepare a clean backup folder.')
    if (location(path) !== 'missing') return changed
    renameSync(temp, path)
    moved = true
    return synced(path)
  } catch (error) {
    if (location(path) !== 'missing') return changed
    throw error
  } finally {
    if (!moved) await rm(temp, { recursive: true, force: true })
  }
}

export async function updateBackupFolder(input: Update): Promise<BackupFolderStatus> {
  const { targetPath: path, runner, repoUrl, branch } = input
  if (!canonicalRemoteKey(repoUrl) || !branch || branch.startsWith('-') || branch === 'HEAD' ||
      (await git(runner, process.cwd(), 'check-ref-format', 'refs/heads/' + branch)).exitCode) {
    throw new MenagerieError('invalid_input', 'Check the backup repository address and branch.')
  }
  const head = await check(input, repoUrl, branch)
  if (typeof head !== 'string') return head.state === 'not_created' ? clone(input) : head
  const ref = 'refs/heads/' + branch
  const remote = await must(runner, path, 'ls-remote', '--refs', 'origin', ref)
  const tip = remote.split('\t')[0]!
  if (head === tip) return synced(path)
  if (!commit.test(tip)) return diverged(path)

  // Even FETCH_HEAD and remote-tracking refs must stay byte-identical on divergence.
  if (head && (await git(runner, path, 'cat-file', '-e', tip)).exitCode === 0) {
    if (!await ancestor(runner, path, head, tip)) return diverged(path)
  } else if (head) {
    const temp = await mkdtemp(join(dirname(path), '.menagerie-check-'))
    try {
      await must(runner, dirname(path), 'clone', '--bare', '--reference', path, '--template=', '--no-local', '--single-branch',
        '--branch', branch, '--', repoUrl, temp)
      if (!await ancestor(runner, temp, head, tip)) return diverged(path)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  const current = await check(input, repoUrl, branch)
  if (typeof current !== 'string') return current
  if (current !== head) return diverged(path)
  await must(runner, path, 'fetch', '--no-tags', '--no-recurse-submodules', 'origin', ref)
  if (await must(runner, path, 'rev-parse', '--verify', 'FETCH_HEAD') !== tip ||
      (head && !await ancestor(runner, path, head, tip))) return diverged(path)
  const beforeMerge = await check(input, repoUrl, branch)
  if (typeof beforeMerge !== 'string') return beforeMerge
  if (beforeMerge !== head) return diverged(path)
  const merge = await git(runner, path, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore',
    '--no-squash', '--commit', tip)
  if (merge.exitCode) return conflict(path, 'Git could not fast-forward safely. Check for files in the way.')
  return inspectBackupFolder({ ...input, expectedRepoUrl: repoUrl, expectedBranch: branch, expectedHeadCommit: tip })
}
