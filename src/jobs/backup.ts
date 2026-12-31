import { homedir } from 'node:os'
import { inspectBackupFolder, updateBackupFolder } from '../adapters/git/backup-folder.ts'
import { checkBackupFolderCollision, resolvePrivateRepoPath, type Platform } from '../core/paths.ts'
import type { ConfigRepoStatus, OrcaRepo } from '../core/ports.ts'
import type { BackupFolderStatus } from '../protocol.ts'
import { failure, type Runtime } from './runtime.ts'

export function unsafe(folder: BackupFolderStatus | null) {
  return folder && ['dirty', 'diverged', 'conflict'].includes(folder.state)
}

export async function backupFolder(r: Runtime, repo: ConfigRepoStatus | null, repos: OrcaRepo[],
  extraPaths: string[] = [], update = false): Promise<BackupFolderStatus | null> {
  const { url, settings: { backupParentDir, projectsRoot }, git: runner } = r
  if (!url || !backupParentDir) return null
  const platform = process.platform as Platform
  const homeDir = homedir()
  let targetPath = backupParentDir
  try {
    targetPath = resolvePrivateRepoPath(backupParentDir, url, platform, homeDir)
    const projectPaths = [...repos, ...r.host.localState.projects].map(item => item.path).concat(extraPaths)
    const collision = checkBackupFolderCollision({ targetPath, projectsRoot, projectPaths,
      appDataDir: r.appDataDir, platform, homeDir })
    if (!collision.ok) return { path: targetPath, state: 'conflict', detail: collision.reason }
    const sourceMirrorPath = repo?.path ?? null
    let branch = 'main'
    if (sourceMirrorPath) {
      const ref = await runner.run({ cwd: sourceMirrorPath, timeoutMs: 5000,
        args: ['symbolic-ref', 'HEAD'] }, r.options)
      if (ref.exitCode || !ref.stdout.startsWith('refs/heads/')) {
        return { path: targetPath, state: 'conflict', detail: 'Check the private repository branch.' }
      }
      branch = ref.stdout.trimEnd().slice('refs/heads/'.length)
    }
    const folder = { targetPath, runner, sourceMirrorPath }
    if (update && repo) return await updateBackupFolder({ ...folder, repoUrl: url, branch,
      emptyMirror: repo.headCommit === null })
    return await inspectBackupFolder({ ...folder, expectedRepoUrl: url, expectedBranch: branch,
      expectedHeadCommit: repo?.headCommit ?? null })
  } catch (error) {
    return { path: targetPath, state: 'conflict', detail: failure(error).message }
  }
}
