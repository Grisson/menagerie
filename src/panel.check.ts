import { set } from 'orca'
import { preview } from './ui/review.tsx'
import { defineCheck } from 'orca/testing'
import type { JobRecord, Plan } from './core/model.ts'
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
export const plan: Plan = {
  schemaVersion: 1, localDigest: 'sha256:' + 'b'.repeat(64), baseCommit: ready.repo!.headCommit,
  request: { kind: 'restore', projectSlugs: ['teapot'], botSlugs: ['fern'], cloneRoot: '~/Projects' },
  workspacePublications: [], warnings: [], conflicts: [],
  actions: [
    { id: 'copy', kind: 'clone-project', projectSlug: 'teapot', botSlug: null,
      summary: 'Create a local copy of Teapot', paths: ['~/Projects/teapot'], needsUser: false },
    { id: 'bot', kind: 'offer-bot', projectSlug: null, botSlug: 'fern',
      summary: 'Create Fern in Orca with the Claude agent.', paths: [], needsUser: true },
    { id: 'files', kind: 'write-bot-files', projectSlug: null, botSlug: 'fern',
      summary: 'Update Fern with a new skill', paths: ['skills/watering/SKILL.md'], needsUser: false }
  ]
}
export const digest = 'sha256:' + 'c'.repeat(64)
export const running: JobRecord = {
  schemaVersion: 1, id: 'job1', kind: 'restore', status: 'running', workerInstanceId: 'worker1',
  startedAt: now - 10000, heartbeatAt: now, finishedAt: null, childPid: null,
  progress: { completed: 1, total: 3, message: 'Creating a local copy of Teapot…' },
  error: null, planDigest: digest, publications: []
}

export const blueprint: ProjectBlueprintSummary = {
  projectName: 'Moon Garden', projectPath: '/home/me/Projects/moon-garden',
  repoUrl: 'https://git.example.com/team/moon-garden.git', baseRef: 'main',
  botSlug: 'otto', botName: 'Otto', botAgent: 'codex', installedLocally: false
}
/** Someone who has the project in Orca but never set up a private backup repository. */
export const contributor: StatusSnapshot = {
  ...ready, settings: { ...ready.settings, privateRepoUrl: null }, repo: null, projects: [], bots: [], lastSyncedAt: null, projectBlueprints: [blueprint]
}
export const importPlan: Plan = {
  ...plan, baseCommit: null,
  request: { kind: 'import-blueprint', repoUrl: blueprint.repoUrl, baseRef: 'main', botSlug: 'otto' },
  actions: [
    { id: 'files', kind: 'write-bot-files', projectSlug: null, botSlug: 'otto',
      summary: 'Update 2 files for Otto', paths: ['SOUL.md', 'skills/review/SKILL.md'], needsUser: false },
    { id: 'tool', kind: 'add-bot-tool', projectSlug: null, botSlug: 'otto',
      summary: 'Add tool calendar, which runs: calendar serve', paths: [], needsUser: false }
  ]
}
/** Someone with a bot and a project in Orca, but no private backup repository. */
export const sharer: StatusSnapshot = {
  ...contributor, projectBlueprints: [],
  localBots: [{ orcaBotId: 'b1', name: 'Fern', agent: 'claude', suggestedSlug: 'fern' }],
  localProjects: [{ orcaRepoId: 'p2', name: blueprint.projectName, path: blueprint.projectPath,
    repoUrl: blueprint.repoUrl, baseRef: 'main' }]
}
export const publishPlan: Plan = {
  ...plan, baseCommit: null,
  request: { kind: 'publish-blueprint', projectRepoUrl: blueprint.repoUrl, baseRef: 'main', botSlug: 'fern',
    bot: { orcaBotId: 'b1', manifest: { schemaVersion: 1, slug: 'fern', name: 'Fern', agent: 'claude',
      model: null, effort: null, codeWork: null, questions: null, tools: [], purpose: null },
      replaceSettings: false } },
  workspacePublications: [{ projectSlug: 'moon-garden', botSlug: 'fern', repoUrl: blueprint.repoUrl,
    path: '.menagerie/bots/fern', baseRef: 'main', workspaceBaseRevision: 'e'.repeat(40),
    branch: 'menagerie/fern-abcdef' }],
  actions: [{ id: 'publish', kind: 'publish-workspace-blueprint', projectSlug: 'moon-garden', botSlug: 'fern',
    summary: 'Publish bot blueprint for "fern" to branch "menagerie/fern-abcdef" targeting "main"',
    paths: ['.menagerie/bots/fern'], needsUser: false }]
}
export const dirtyFolder: StatusSnapshot = {
  ...ready, backupFolder: { path: '/home/me/Backups/private', state: 'dirty',
    detail: 'MEMORY.md for Fern was edited by hand.' }
}
export const folderPlan: Plan = {
  ...plan, request: { kind: 'connect' }, actions: [{
    id: 'folder', kind: 'update-backup-folder', projectSlug: null, botSlug: null,
    summary: 'Clone your backups into the backup folder', paths: ['/home/me/Backups/private'], needsUser: false
  }]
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

function scenario(snapshot: StatusSnapshot, view = 'sync', changes: Plan | null = null, focus: CurrentBotResult = fern) {
  return {
    persisted: { plugin: { view } },
    requests: {
      'bot.current': ok(focus),
      'status.get': ok(snapshot),
      'plan.createForBot': ok({ plan: changes ?? plan, digest }),
      'repo.checkVisibility': () => {
        // Visual checks cannot click Preview. Seed only the check renderer after status loads.
        if (changes) set(preview, { plan: changes, digest })
        return ok({ visibility: 'auth_required' as const, checkedAt: now, detail: null })
      },
      'plan.create': ok({ plan: changes ?? plan, digest }),
      'doctor.run': ok(doctor)
    }
  }
}

// Seeds the preview as if Preview had been pressed. For screens that never check repository privacy.
function reviewing(snapshot: StatusSnapshot, changes: Plan) {
  const base = scenario(snapshot)
  return { ...base, requests: { ...base.requests, 'status.get': () => {
    set(preview, { plan: changes, digest })
    return ok(snapshot)
  } } }
}

export default defineCheck({
  fresh: scenario({ ...sharer, projectBlueprints: [blueprint] }),
  'settings-unconfigured': scenario(sharer, 'settings'),
  'restore-unconfigured': scenario(sharer, 'restore'),
  settings: scenario(ready, 'settings'),
  'restore-missing': scenario(restore, 'restore'),
  ready: scenario(ready),
  'plan-review': scenario(restore, 'restore', plan),
  'secret-blocked': scenario(restore, 'restore', {
    ...plan, conflicts: [{ path: 'bots/fern/MEMORY.md', message: 'Line 8 · Possible secret (API key)' }]
  }),
  conflict: scenario(restore, 'restore', {
    ...plan, conflicts: [
      { path: 'SOUL.md', message: 'Both copies changed. Choose which instructions to keep.' },
      { path: '~/Projects/teapot', message: 'This folder points to a different repository.' }
    ]
  }),
  'running-job': scenario({ ...ready, job: running }),
  error: scenario(ready, 'doctor'),
  'legacy-checklist': scenario(restore, 'checklist'),
  'legacy-save': scenario(ready, 'save'),
  'first-save': scenario(unsaved),
  'empty-backup': scenario({ ...ready, repo: { ...ready.repo!, headCommit: null }, bots: [], projects: [] }),
  'connection-preview': scenario({ ...ready, repo: null }, 'settings'),
  'settings-issues': scenario({ ...dirtyFolder, configIssues: [{ path: 'repo', message: 'Check your connection.' }] }, 'settings'),
  'finish-setup': scenario({ ...ready, repo: null }),
  'setup-needed': scenario({ ...ready, configIssues: [{ path: 'repo', message: 'Check your connection.' }] }),
  'not-bot': scenario(ready, 'sync', null, { kind: 'not_bot', workspaceId: null, reason: 'no_workspace' }),
  unavailable: scenario(ready, 'sync', null, { kind: 'unavailable', workspaceId: null, reason: 'host_unavailable' }),
  'contributor-blueprints': scenario(contributor, 'restore'),
  'import-review': reviewing(contributor, importPlan),
  'import-running': scenario({ ...contributor, job: { ...running, kind: 'import-blueprint',
    progress: { completed: 1, total: 2, message: 'Adding Otto’s instructions…' } } }),
  'share-bot': scenario(sharer),
  'share-bot-connected': scenario({ ...ready, localBots: sharer.localBots, localProjects: sharer.localProjects }),
  'publish-review': reviewing(sharer, publishPlan),
  'publish-complete': scenario({ ...sharer, job: { ...running, kind: 'publish-blueprint', status: 'succeeded',
    finishedAt: now, progress: null, publications: [{ botSlug: 'fern', branch: 'menagerie/fern-abcdef',
      commit: 'f'.repeat(40), prUrl: 'https://git.example.com/team/moon-garden/pull/7' }] } }),
  'backup-folder-edited': scenario(dirtyFolder, 'settings'),
  'backup-folder-missing': scenario({ ...ready, backupFolder: { path: '/home/me/Backups/private',
    state: 'not_created', detail: 'The folder will be made the next time you update it.' } }, 'settings'),
  'backup-folder-review': scenario(ready, 'settings', folderPlan)
})
