import { set } from 'orca'
import { preview } from './ui/review.tsx'
import { defineCheck } from 'orca/testing'
import type { JobRecord, Plan } from './core/model.ts'
import type { DoctorReport, Reply, StatusSnapshot } from './protocol.ts'

export function ok<T>(value: T): Reply<T> {
  return { ok: true, value }
}

const now = Date.now()
export const ready: StatusSnapshot = {
  backupFolder: null, projectBlueprints: [],
  settingsIssues: [], configIssues: [], job: null, lastSyncedAt: now - 600000,
  repo: { url: 'https://git.example.com/me/private.git', headCommit: 'a'.repeat(40),
    ahead: 0, behind: 0, dirty: false },
  projects: [{ name: 'Teapot', slug: 'teapot', orcaId: 'p1', state: 'in_sync', detail: null }],
  bots: [{ name: 'Fern', slug: 'fern', orcaId: 'b1', state: 'in_sync', detail: null }]
}
export const restore: StatusSnapshot = {
  ...ready,
  projects: [{ ...ready.projects[0], orcaId: null, state: 'not_installed' }],
  bots: [{ ...ready.bots[0], orcaId: null, state: 'not_installed', detail: 'Use the Claude agent.' }]
}
export const plan: Plan = {
  schemaVersion: 1, localDigest: 'sha256:' + 'b'.repeat(64), baseCommit: ready.repo!.headCommit,
  request: { kind: 'restore', projectSlugs: ['teapot'], botSlugs: ['fern'] },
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
  progress: { completed: 1, total: 3, message: 'Copying Teapot into your Projects folder…' },
  error: null, planDigest: digest, publications: []
}

const doctor: DoctorReport = {
  checkedAt: now,
  checks: [
    { id: 'orca', label: 'Orca command-line tool', result: 'error', detail: 'Could not find Orca.',
      fix: 'Enter the full Orca CLI path in Menagerie settings.' },
    { id: 'git', label: 'Git', result: 'ok', detail: 'Installed', fix: null },
    { id: 'agents', label: 'Installed agents', result: 'ok', detail: 'Claude and Codex', fix: null },
    { id: 'folder', label: 'Projects folder', result: 'ok', detail: '/home/me/Projects', fix: null }
  ]
}

function scenario(snapshot: StatusSnapshot, view = 'sync', changes: Plan = plan) {
  return {
    persisted: { plugin: { view } },
    requests: {
      'status.get': ok(snapshot),
      'repo.checkVisibility': () => {
        // Visual checks cannot click Preview. Seed only the check renderer after status loads.
        if (view === 'restore') set(preview, { plan: changes, digest })
        return ok({ visibility: 'auth_required' as const, checkedAt: now, detail: null })
      },
      'plan.create': ok({ plan: changes, digest }),
      'doctor.run': ok(doctor)
    }
  }
}

export default defineCheck({
  fresh: scenario({ ...ready, repo: null, projects: [], bots: [], lastSyncedAt: null }),
  ready: scenario(ready),
  'plan-review': scenario(restore, 'restore'),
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
  checklist: scenario(restore, 'checklist'),
  save: scenario(ready, 'save')
})
