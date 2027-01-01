import { defineCheck } from 'orca/testing'
import type { JobOutcome, JobRecord, PlanRequest } from './core/model.ts'
import type { CurrentBotResult, DoctorReport, ProjectBlueprintSummary, Reply, StatusSnapshot } from './protocol.ts'

export function ok<T>(value: T): Reply<T> {
  return { ok: true, value }
}

const now = Date.now()
export const ready: StatusSnapshot = {
  settings: { privateRepoUrl: 'https://git.example.com/me/private.git', backupParentDir: null, orcaCliPath: null },
  backupFolder: null, projectBlueprints: [],
  settingsIssues: [], configIssues: [], job: null, lastSyncedAt: now - 600000,
  repo: { url: 'https://git.example.com/me/private.git', headCommit: 'a'.repeat(40),
    ahead: 0, behind: 0, dirty: false },
  projects: [{ name: 'Teapot', slug: 'teapot', orcaId: 'p1', state: 'in_sync', detail: null }],
  bots: [{ name: 'Fern', slug: 'fern', orcaId: 'b1', source: { kind: 'private' }, state: 'in_sync', detail: null }]
}
export const restore: StatusSnapshot = {
  ...ready,
  projects: [{ ...ready.projects[0], orcaId: null, state: 'not_installed' }],
  bots: [{ ...ready.bots[0], orcaId: null, state: 'not_installed', detail: 'Use the Claude agent.' }]
}
export const digest = 'sha256:' + 'c'.repeat(64)
export const running: JobRecord = {
  schemaVersion: 1, id: 'job1', kind: 'restore', status: 'running', workerInstanceId: 'worker1',
  startedAt: now - 10000, heartbeatAt: now, finishedAt: null, childPid: null,
  progress: { completed: 1, total: 3, message: 'Creating a local copy of Teapot…' },
  error: null, planDigest: digest, publications: [], outcome: null
}
const nothing: JobOutcome = { subject: null, problems: [], warnings: [], steps: [], changes: [] }
export function succeeded(outcome: Partial<JobOutcome> = {}, job: Partial<JobRecord> = {}): JobRecord {
  return { ...running, status: 'succeeded', finishedAt: now, progress: null, outcome: { ...nothing, ...outcome }, ...job }
}
/** A job that stopped before changing anything. */
export function blocked(problems: JobOutcome['problems'], outcome: Partial<JobOutcome> = {}): JobRecord {
  return { ...running, status: 'failed', finishedAt: now, progress: null, outcome: { ...nothing, ...outcome, problems },
    error: { code: 'conflict', message: problems[0].message + ' Nothing was changed.', retryable: false } }
}

export const blueprint: ProjectBlueprintSummary = {
  projectName: 'Moon Garden', projectPath: '/home/me/Projects/moon-garden',
  repoUrl: 'https://git.example.com/team/moon-garden.git', baseRef: 'main',
  botSlug: 'otto', botName: 'Otto', botAgent: 'codex', installedLocally: false,
  tools: ['calendar: calendar serve', 'notes: https://notes.example.com/mcp']
}
/** Someone who has the project in Orca but never set up a private backup repository. */
export const contributor: StatusSnapshot = {
  ...ready, settings: { ...ready.settings, privateRepoUrl: null }, repo: null, projects: [], bots: [], lastSyncedAt: null, projectBlueprints: [blueprint]
}
/** Someone with a bot and a project in Orca, but no private backup repository. */
export const sharer: StatusSnapshot = {
  ...contributor, projectBlueprints: [],
  localBots: [{ orcaBotId: 'b1', name: 'Fern', agent: 'claude', suggestedSlug: 'fern' }],
  localProjects: [{ orcaRepoId: 'p2', name: blueprint.projectName, path: blueprint.projectPath,
    repoUrl: blueprint.repoUrl, baseRef: 'main' }]
}
export const dirtyFolder: StatusSnapshot = {
  ...ready, backupFolder: { path: '/home/me/Backups/private', state: 'dirty',
    detail: 'MEMORY.md for Fern was edited by hand.' }
}
const unsaved: StatusSnapshot = { ...ready, bots: [{ name: 'Fern', orcaId: 'b1', slug: null, state: 'not_saved', detail: null }] }

const doctor: DoctorReport = {
  checkedAt: now,
  checks: [
    { id: 'orca', label: 'Orca command-line tool', result: 'error', detail: 'Could not find Orca.',
      fix: 'Enter the full Orca CLI path on the Settings tab.' },
    { id: 'git', label: 'Git', result: 'ok', detail: 'Installed', fix: null },
    { id: 'agents', label: 'Installed agents', result: 'ok', detail: 'Claude and Codex', fix: null },
    { id: 'folder', label: 'Backup folder', result: 'ok', detail: 'Optional', fix: null }
  ]
}

export const fern = { kind: 'bot', workspaceId: 'A', bot: sharer.localBots![0] } as const

function scenario(snapshot: StatusSnapshot, view = 'sync', focus: CurrentBotResult = fern) {
  return {
    persisted: { plugin: { view } },
    requests: {
      'bot.current': ok(focus),
      'status.get': ok(snapshot),
      'job.run': ({ kind }: PlanRequest) => ok({ ...running, kind }),
      'job.runForBot': ({ request }: { request: PlanRequest }) => ok({ ...running, kind: request.kind }),
      'repo.checkVisibility': ok({ visibility: 'auth_required' as const, checkedAt: now, detail: null }),
      'doctor.run': ok(doctor)
    }
  }
}

export default defineCheck({
  fresh: scenario({ ...sharer, projectBlueprints: [blueprint] }),
  'settings-unconfigured': scenario(sharer, 'settings'),
  'restore-unconfigured': scenario(sharer, 'restore'),
  settings: scenario(ready, 'settings'),
  'restore-ready': scenario(ready, 'restore'),
  'restore-no-match': scenario(ready, 'restore', { ...fern, bot: { ...fern.bot, orcaBotId: 'b2', name: 'Otto' } }),
  'restore-not-bot': scenario(ready, 'restore', { kind: 'not_bot', workspaceId: null, reason: 'no_workspace' }),
  'restore-unavailable': scenario(ready, 'restore', { kind: 'unavailable', workspaceId: null, reason: 'host_unavailable' }),
  'restore-missing': scenario(restore, 'restore'),
  ready: scenario(ready),
  'secret-blocked': scenario({ ...restore, job: blocked([
    { path: 'bots/fern/MEMORY.md', message: 'secret_detected: Line 8 · Possible secret (API key)' }
  ], { subject: 'Fern' }) }, 'restore'),
  conflict: scenario({ ...restore, job: blocked([
    { path: 'SOUL.md', message: 'Both copies changed. Choose which instructions to keep.' },
    { path: '~/Projects/teapot', message: 'This folder points to a different repository.' }
  ]) }, 'restore'),
  'restore-complete': scenario({ ...restore, job: succeeded({
    changes: ['Create a local copy of Teapot'],
    warnings: ['Backup folder left alone. MEMORY.md for Fern was edited by hand.'],
    steps: [{ botSlug: 'fern', summary: 'Create Fern in Orca with the Claude agent.' }]
  }) }, 'restore'),
  'save-up-to-date': scenario({ ...ready, job: succeeded({ subject: 'Fern' }, { kind: 'save',
    progress: { completed: 1, total: 1, message: 'Everything is already up to date.' } }) }),
  'save-failed-partway': scenario({ ...ready, job: { ...running, kind: 'save', status: 'failed', finishedAt: now,
    progress: null, error: { code: 'git_failed', message: 'Could not upload your backup.', retryable: true },
    publications: [{ botSlug: 'fern', branch: 'menagerie/fern-abcdef', commit: 'f'.repeat(40),
      prUrl: 'https://git.example.com/me/teapot/pull/3' }] } }),
  'running-job': scenario({ ...ready, job: running }, 'restore'),
  error: scenario(ready, 'doctor'),
  'legacy-checklist': scenario(restore, 'checklist'),
  'legacy-save': scenario(ready, 'save'),
  'first-save': scenario(unsaved),
  'empty-backup': scenario({ ...ready, repo: { ...ready.repo!, headCommit: null }, bots: [], projects: [] }),
  'connection-setup': scenario({ ...ready, repo: null }, 'settings'),
  'settings-issues': scenario({ ...dirtyFolder, configIssues: [{ path: 'repo', message: 'Check your connection.' }] }, 'settings'),
  'finish-setup': scenario({ ...ready, repo: null }),
  'setup-needed': scenario({ ...ready, configIssues: [{ path: 'repo', message: 'Check your connection.' }] }),
  'not-bot': scenario(ready, 'sync', { kind: 'not_bot', workspaceId: null, reason: 'no_workspace' }),
  unavailable: scenario(ready, 'sync', { kind: 'unavailable', workspaceId: null, reason: 'host_unavailable' }),
  'contributor-blueprints': scenario(contributor, 'restore'),
  'import-running': scenario({ ...contributor, job: { ...running, kind: 'import-blueprint',
    progress: { completed: 1, total: 2, message: 'Adding Otto’s instructions…' } } }, 'restore'),
  'share-bot': scenario(sharer),
  'share-bot-connected': scenario({ ...ready, localBots: sharer.localBots, localProjects: sharer.localProjects }),
  'publish-complete': scenario({ ...sharer, job: succeeded({ subject: 'Fern',
    changes: ['Publish bot blueprint for "fern" to branch "menagerie/fern-abcdef" targeting "main"'],
    warnings: ['Bot memory (MEMORY.md and memory/) is never included in a shared bot blueprint and stays local on this computer.']
  }, { kind: 'publish-blueprint', publications: [{ botSlug: 'fern', branch: 'menagerie/fern-abcdef',
    commit: 'f'.repeat(40), prUrl: 'https://git.example.com/team/moon-garden/pull/7' }] }) }),
  'backup-folder-edited': scenario(dirtyFolder, 'settings'),
  'backup-folder-missing': scenario({ ...ready, backupFolder: { path: '/home/me/Backups/private',
    state: 'not_created', detail: 'The folder will be made the next time you update it.' } }, 'settings')
})
