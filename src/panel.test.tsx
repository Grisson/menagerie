import { settings } from 'orca'
import { mockHost, mount, test, type MockRequests, type TestPanel } from 'orca/testing'
import * as panel from './panel.tsx'
import scenarios, { blueprint, contributor, digest, dirtyFolder, fern, folderPlan, importPlan, ok, plan,
  publishPlan, ready, restore, running, sharer } from './panel.check.ts'
import type { MenagerieSettings, PlanRequest } from './core/model.ts'
import type { BackupFolderState } from './protocol.ts'

// Orca's Node test renderer schedules each draw with setImmediate.
declare function setImmediate(callback: () => void): void

function expect(condition: unknown, detail: string) {
  if (!condition) throw new Error(detail)
}

function clean(p: TestPanel) {
  const issues = [...p.warnings, ...p.errors, ...p.refusals]
  expect(!issues.length, JSON.stringify(issues))
  p.unmount()
}

function open(name: keyof typeof scenarios = 'ready', overrides: MockRequests = {}) {
  const { requests, persisted } = scenarios[name]
  return mount(panel, { host: mockHost({ requests: {
    ...requests, 'repo.checkVisibility': scenarios.ready.requests['repo.checkVisibility'], ...overrides
  } }), persisted })
}

const button = (text: string) => ({ type: 'Button', text })
const tabs = { type: 'Tabs' }
const approve = { label: 'I approve these changes' }
const trust = { label: /I trust these bot/ }
const apply = button('Apply changes')
const setupLink = button('Set up private backup · Open Settings')
const attention = button('Setup needs attention · Open Settings')
const save = button('Save Fern')
const restoreBot = button('Restore Fern')
const options = { type: 'Collapsible', label: 'Options' }
const advanced = { type: 'Collapsible', label: 'Advanced save' }

const repoField = { label: 'Private backup repo URL' }
const cloneField = { label: 'Folder for cloned projects' }

test('fresh setup shows unconfigured notice on Sync, configures in Settings and previews connection in Settings', async () => {
  let kind = ''
  let reads = 0
  const saves: MenagerieSettings[] = []
  const p = await open('fresh', {
    'status.get': () => {
      reads++
      return saves.length ? ok({ ...contributor, settings: saves[0] }) : scenarios.fresh.requests['status.get']
    },
    'settings.save': input => {
      saves.push(input)
      return ok(input)
    },
    'plan.create': request => {
      kind = request.kind
      return ok({ plan: { ...plan, request }, digest })
    }
  })
  expect(p.find(setupLink), 'missing unconfigured notice')
  expect(!p.find(repoField) && !p.find({ label: 'Backup folder location' }) && !p.find(button('Save settings')),
    'inline backup configuration shown on Sync')
  expect(!p.find(button('Preview connection')), 'preview connection shown before configuring URL')
  expect(p.find(button('Share Fern')) && !p.find(button('Preview import')), 'sharing hidden')
  await p.press(setupLink)
  expect(p.valueOf(tabs) === 'settings' && p.find(repoField) && p.find({ label: 'Backup folder location' }) &&
    p.find({ label: 'Orca CLI path' }), 'Settings fields missing after Open Settings')
  await p.type(repoField, ' ' + ready.repo!.url + ' ')
  await p.type({ label: 'Backup folder location' }, '  ')
  await p.press(button('Save settings'))
  expect(reads === 2 && saves.length === 1 && saves[0].privateRepoUrl === ready.repo!.url &&
    saves[0].backupParentDir === null && saves[0].orcaCliPath === null, 'wrong settings or refresh')
  expect(p.find({ text: 'Settings saved.' }), 'missing confirmation')
  await p.select(tabs, 'sync')
  expect(!p.find({ text: 'Not configured' }) && !p.find(repoField) && p.find(button('Finish setup')),
    'configured Sync state not updated')
  await p.press(button('Finish setup'))
  expect(p.find({ text: ready.repo!.url }), 'configured URL missing')
  await p.press(button('Preview connection'))
  expect(kind === 'connect' && p.find(apply)?.disabled, 'connection should require review')
  clean(p)
})

test('non-Settings screens never show inline backup config and Open Settings navigates from Sync and Restore', async () => {
  const p = await open('fresh')
  for (const tab of ['sync', 'restore'] as const) {
    await p.select(tabs, tab)
    expect(!p.find(repoField) && !p.find({ label: 'Backup folder location' }) &&
      !p.find({ label: 'Orca CLI path' }) && !p.find(button('Save settings')),
      'inline backup configuration shown on ' + tab)
    expect(tab === 'sync' ? p.find(setupLink) : p.find({ text: 'Not configured' }) && p.find(button('Open Settings')),
      'missing notice on ' + tab)
  }
  await p.select(tabs, 'sync')
  await p.press(setupLink)
  expect(p.valueOf(tabs) === 'settings' && p.find(repoField), 'Open Settings from Sync failed')
  await p.select(tabs, 'restore')
  await p.press(button('Open Settings'))
  expect(p.valueOf(tabs) === 'settings' && p.find(repoField), 'Open Settings from Restore failed')
  clean(p)
})

test('clearing the backup repo URL in Settings returns Sync to unconfigured while preserving standalone sharing', async () => {
  let currentSettings: MenagerieSettings = {
    privateRepoUrl: ready.repo!.url, backupParentDir: '/home/me/Backups', orcaCliPath: '/usr/local/bin/orca-ide'
  }
  const p = await open('settings', {
    'status.get': () => ok({
      ...sharer,
      settings: currentSettings,
      repo: currentSettings.privateRepoUrl ? ready.repo : null,
      projects: currentSettings.privateRepoUrl ? ready.projects : [],
      bots: currentSettings.privateRepoUrl ? ready.bots : []
    }),
    'settings.save': input => {
      currentSettings = input
      return ok(input)
    }
  })
  expect(p.valueOf(repoField) === ready.repo!.url &&
    p.valueOf({ label: 'Backup folder location' }) === '/home/me/Backups' &&
    p.valueOf({ label: 'Orca CLI path' }) === '/usr/local/bin/orca-ide', 'Settings fields not populated')
  await p.type(repoField, ' ', { replace: true })
  await p.press(button('Save settings'))
  expect(currentSettings.privateRepoUrl === null &&
    currentSettings.backupParentDir === '/home/me/Backups' &&
    currentSettings.orcaCliPath === '/usr/local/bin/orca-ide', 'other Settings fields not preserved')
  await p.select(tabs, 'sync')
  expect(p.find(setupLink) &&
    !p.find(button('Preview connection')) && !p.find(repoField), 'Sync did not return to unconfigured notice')
  await p.select({ label: 'Project' }, 'p2')
  expect(p.find(button('Share Fern'))?.disabled === false, 'standalone share selectors broken')
  clean(p)
})

test('Settings keeps invalid input masked for correction and blocks saving during jobs', async () => {
  const message = 'Enter an HTTPS or SSH repository URL without passwords or tokens.'
  const p = await open('settings', {
    'settings.save': { ok: false, error: { code: 'invalid_input', message, retryable: false } }
  })
  expect(p.valueOf(repoField) === ready.repo!.url, 'missing current URL')
  const url = 'https://me:example@git.example.com/me/private.git'
  await p.type(repoField, url, { replace: true })
  await p.type({ label: 'Orca CLI path' }, '/bin/orca')
  await p.press(button('Save settings'))
  expect(p.find({ text: message }) && !p.find({ text: /me:example/ }), 'unsafe or missing error')
  expect(p.valueOf(repoField) === url && p.find(repoField)?.props.type === 'password' &&
    p.valueOf({ label: 'Orca CLI path' }) === '/bin/orca', 'draft cleared or exposed')
  await p.post('job.changed', running)
  expect(p.find(button('Save settings'))?.disabled, 'save available during job')
  clean(p)
})

test('Restore asks for a folder only for selected missing projects', async () => {
  const requests: PlanRequest[] = []
  const p = await open('restore-missing', {
    'plan.create': request => {
      requests.push(request)
      return ok({ plan, digest })
    }
  })
  expect(p.find(cloneField) && p.find(button('Preview Restore'))?.disabled, 'folder required')
  await p.type(cloneField, '  ')
  expect(p.find(button('Preview Restore'))?.disabled, 'blank folder accepted')
  await p.type(cloneField, '~/Code ')
  await p.press(button('Preview Restore'))
  const request = requests[0]
  expect(request.kind === 'restore' && request.cloneRoot === '~/Code' &&
    request.projectSlugs[0] === 'teapot', 'wrong clone destination')
  await p.press(button('Back'))
  await p.post('status.changed', ready)
  expect(!p.find(cloneField) && p.find(button('Preview Restore'))?.disabled === false, 'existing project blocked')
  await p.press(button('Preview Restore'))
  expect(requests[1].kind === 'restore' && requests[1].cloneRoot === null, 'stale clone path')
  clean(p)
})

test('public and unknown repositories block saves and restores', async () => {
  for (const visibility of ['public', 'unknown'] as const) {
    const p = await open('ready', {
      'repo.checkVisibility': ok({ visibility, detail: null, checkedAt: 1 })
    })
    expect(p.find(save)?.disabled && p.find(restoreBot)?.disabled && p.find(attention), 'private actions enabled')
    await p.select(tabs, 'restore')
    expect(!p.find(button('Preview Restore')), 'restore enabled')
    clean(p)
  }
})

test('restore honors clone selection and requires two fresh approvals for each digest', async () => {
  const starts: string[] = []
  const requests: PlanRequest[] = []
  const second = 'sha256:' + 'd'.repeat(64)
  const p = await open('ready', {
    'status.get': ok(restore),
    'plan.create': request => {
      requests.push(request)
      return ok({ plan, digest: requests.length === 1 ? digest : second })
    },
    'job.start': input => {
      starts.push(input.planDigest)
      return ok(running)
    }
  })
  await p.select(tabs, 'restore')
  await p.toggle({ label: /Clone project/ })
  expect(!p.find(cloneField), 'folder shown for bot only')
  await p.press(button('Preview Restore'))
  const req = requests[0]
  expect(req.kind === 'restore' && req.cloneRoot === null && !req.projectSlugs.length && req.botSlugs[0] === 'fern', 'wrong selection')
  expect(p.rowsOf({ type: 'Table' }).length === 5, 'missing changes')
  await p.toggle(approve)
  expect(p.find(apply)?.disabled, 'trust required')
  await p.toggle(trust)
  await p.press(button('Back'))
  await p.press(button('Preview Restore'))
  expect(!p.valueOf(approve) && !p.valueOf(trust), 'approval reused')
  await p.toggle(trust)
  expect(p.find(apply)?.disabled, 'approval required')
  await p.toggle(approve)
  await p.press(apply)
  expect(starts.length === 1 && starts[0] === second, 'wrong digest')
  expect(p.find({ type: 'Progress' }), 'no progress')
  await p.select(tabs, 'restore')
  expect(p.find({ label: /Create Fern in Orca with the Claude agent/ }), 'missing bot step')
  clean(p)
})

test('secret conflicts display only location and rule, never matching contents', async () => {
  const p = await open('secret-blocked', {
    'plan.create': ok({ digest, plan: { ...plan, conflicts: [
      { path: 'bots/fern/MEMORY.md', message: 'Line 8 · Possible secret (API key) = keep-this-hidden' }
    ] } })
  })
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(button('Preview Restore'))
  const tree = JSON.stringify(p.tree())
  expect(tree.includes('MEMORY.md') && tree.includes('Line 8') && tree.includes('API key'), tree)
  expect(!tree.includes('keep-this-hidden') && !p.find(apply), 'unsafe preview')
  expect(p.find({ type: 'Callout' })?.props.tone === 'danger', 'missing block banner')
  clean(p)
})

test('a conflict explains both problems and prevents approval', async () => {
  const p = await open('conflict')
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(button('Preview Restore'))
  expect(p.find({ text: 'SOUL.md' }) && p.find({ text: /different repository/ }), 'missing conflict')
  expect(!p.find(approve) && !p.find(apply), 'approval available')
  clean(p)
})

test('setup check, checklist and status updates are reachable from sync', async () => {
  const p = await open()
  await p.select(tabs, 'settings')
  await p.press(button('Check setup'))
  expect(p.find({ text: /full Orca CLI path/ }) && p.find({ text: 'Git' }), 'missing diagnostics')
  await p.post('status.changed', restore)
  await p.select(tabs, 'restore')
  const task = { label: /Create Fern/ }
  await p.toggle(task)
  expect(p.valueOf(task) && p.find({ text: /bot tools connect/ }), 'missing checklist')
  await p.select(tabs, 'settings')
  expect(p.find({ text: /need attention/ }), 'status not updated')
  clean(p)
})

test('saving a bot blueprint previews files, branches and revision, then links to the result', async () => {
  const requests: PlanRequest[] = []
  const publication = {
    projectSlug: 'teapot', botSlug: 'fern', repoUrl: 'https://git.example.com/me/teapot.git',
    path: '.menagerie/bots/fern', baseRef: 'main', workspaceBaseRevision: 'a'.repeat(40),
    branch: 'menagerie/fern-abcdef'
  }
  const p = await open('ready', {
    'plan.create': request => {
      requests.push(request)
      return ok({ digest, plan: { ...plan, request, workspacePublications: [publication],
        actions: [{ ...plan.actions[2], kind: 'publish-workspace-blueprint',
          paths: ['bot.json', 'SOUL.md', 'skills/watering/SKILL.md'] }] } })
    }
  })
  await p.select(tabs, 'settings')
  await p.toggle(advanced)
  await p.toggle({ label: /Project · Teapot/ })
  await p.toggle({ label: /Bot · Fern/ })
  await p.toggle({ label: 'Replace saved settings' })
  for (const [label, value] of [['Agent', 'claude'], ['Purpose (optional)', 'Water plants'], ['Model', 'test'], ['Effort', 'high']]) {
    await p.type({ label }, value)
  }
  await p.select({ label: /writes code/ }, 'workers')
  await p.select({ label: /questions go/ }, 'chat')
  await p.toggle({ label: /Publish a bot blueprint/ })
  await p.type({ label: 'Project short name' }, 'teapot')
  await p.press(button('Preview Save'))
  const request = requests[0]
  if (request.kind !== 'save') throw new Error('expected save')
  const { source, manifest } = request.bots[0]
  expect(request.projects[0].orcaRepoId === 'p1' && source.kind === 'workspace' &&
    source.path === publication.path && manifest?.model === 'test' && manifest.effort === 'high' &&
    manifest.codeWork === 'workers' && manifest.questions === 'chat', 'wrong save request')
  expect(JSON.stringify(p.tree()).includes('Bot settings will be replaced'), 'no replacement warning')
  for (const field of [...Object.values(publication), 'SOUL.md']) {
    expect(JSON.stringify(p.tree()).includes(field), 'missing ' + field)
  }
  const prUrl = 'https://git.example.com/me/teapot/pull/1'
  await p.post('job.changed', { ...running, kind: 'save', status: 'succeeded', finishedAt: Date.now(),
    publications: [{ botSlug: 'fern', branch: publication.branch, commit: 'f'.repeat(40), prUrl }] })
  expect(p.find({ type: 'Link' })?.props.href === prUrl, 'missing pull request')
  clean(p)
})

test('large previews stay paged and live job messages stay bounded', async () => {
  const paths = Array.from({ length: 7000 }, (_, i) => 'path-' + i)
  const p = await open('plan-review', {
    'plan.create': ok({ digest, plan: { ...plan, actions: [{ ...plan.actions[2], paths }] } })
  })
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(button('Preview Restore'))
  expect(p.rowsOf({ type: 'Table' }).length === 10, 'page too large')
  await p.press(button('Next'))
  expect(p.rowsOf({ type: 'Table' })[0] === '10', 'wrong page')
  await p.post('job.changed', { ...running, progress: { completed: 1, total: null, message: 'Working'.repeat(10000) } })
  expect(p.find({ text: /Working/ }) && JSON.stringify(p.tree()).length < 16000, 'progress missing or too long')
  clean(p)
})

test('a changed repository invalidates approval before starting a job', async () => {
  const p = await open('plan-review')
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(button('Preview Restore'))
  await p.toggle(approve)
  await p.toggle(trust)
  await p.post('status.changed', { ...restore, repo: { ...ready.repo!, headCommit: 'f'.repeat(40) } })
  expect(!p.find(apply) && p.find({ text: /repository changed/ }), 'stale approval remained')
  clean(p)
})

test('a stale plan reply asks for a new preview and clears approvals', async () => {
  const p = await open('plan-review', {
    'job.start': { ok: false, error: { code: 'plan_stale', message: 'Something changed. Preview again.', retryable: true } }
  })
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(button('Preview Restore'))
  await p.toggle(trust)
  await p.toggle(approve)
  await p.press(apply)
  expect(p.find({ text: /Preview again/ }) && !p.find(apply), 'stale plan still visible')
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(button('Preview Restore'))
  expect(!p.valueOf(trust) && !p.valueOf(approve), 'approval reused after stale reply')
  clean(p)
})

test('new bots require only an agent, and a blank purpose is sent as null', async () => {
  const requests: PlanRequest[] = []
  const p = await open('settings', {
    'status.get': ok({ ...ready, bots: [{ ...ready.bots[0], slug: null, state: 'not_saved' }] }),
    'plan.create': request => {
      requests.push(request)
      return ok({ digest, plan: { ...plan, request } })
    }
  })
  await p.toggle(advanced)
  await p.toggle({ label: /Bot · Fern/ })
  await p.press(button('Preview Save'))
  expect(!requests.length && p.find({ text: /Enter an agent for each bot/ }), 'invalid preview')
  await p.type({ label: 'Agent' }, 'claude')
  await p.type({ label: 'Purpose (optional)' }, '-x')
  await p.press(button('Preview Save'))
  expect(!requests.length && p.find({ text: /do not start it with a hyphen/ }), 'unsafe purpose sent')
  await p.type({ label: 'Purpose (optional)' }, '  ', { replace: true })
  await p.press(button('Preview Save'))
  await p.press(button('Back'))
  await p.toggle(advanced)
  await p.type({ label: 'Purpose (optional)' }, ' Tend plants ', { replace: true })
  await p.press(button('Preview Save'))
  const [request, typed] = requests
  expect(request.kind === 'save' && request.bots[0].source.kind === 'private' &&
    request.bots[0].manifest?.agent === 'claude' && request.bots[0].manifest.purpose === null && request.bots[0].slug === 'fern', 'wrong private save')
  expect(typed.kind === 'save' && typed.bots[0].manifest?.purpose === 'Tend plants', 'purpose not trimmed')
  clean(p)
})

test('restore waits for a click when reopened', async () => {
  let calls = 0
  const p = await open('plan-review', {
    'plan.create': () => {
      calls++
      return ok({ plan, digest })
    }
  })
  expect(!calls && !p.find(apply), 'automatic preview')
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(button('Preview Restore'))
  expect(calls === 1 && p.find(apply), 'missing requested preview')
  clean(p)
})

test('plain URL and sign-in errors remain readable while credential values stay hidden', async () => {
  const url = 'Use a repository URL without a password or token.'
  const git = 'Git needs credentials. Sign in and try again.'
  const p = await open('ready', {
    'status.get': ok({ ...ready,
      settingsIssues: [{ path: '$.privateRepoUrl', message: url }],
      configIssues: [{ path: '$.projects[0].repoUrl', message: 'token=keep-this-hidden' }],
      job: { ...running, status: 'failed', finishedAt: Date.now(),
        error: { code: 'git_failed', message: git, retryable: true } }
    })
  })
  expect(p.find(attention) && p.find(save)?.disabled, 'unblocked or missing hint')
  await p.press(attention)
  const tree = JSON.stringify(p.tree())
  expect(tree.includes(url) && tree.includes(git) && tree.includes('Private backup repo URL'), tree)
  expect(!tree.includes('Remove the secret') && !tree.includes('keep-this-hidden') && !tree.includes('$.'), tree)
  clean(p)
})

test('explicit scanner findings show only the location and rule', async () => {
  const p = await open('plan-review', {
    'plan.create': ok({ digest, plan: { ...plan, conflicts: [
      { path: 'SOUL.md', message: 'secret_detected line 12 password = keep-this-hidden' }
    ] } })
  })
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(button('Preview Restore'))
  const tree = JSON.stringify(p.tree())
  expect(tree.includes('Remove the secret') && tree.includes('Line 12') && tree.includes('password'), tree)
  expect(!tree.includes('keep-this-hidden') && !tree.includes('secret_detected'), tree)
  clean(p)
})

test('cancel targets the running job and waits for its completion event', async () => {
  let id = ''
  const p = await open('running-job', {
    'job.cancel': input => {
      id = input.jobId
      return ok(running)
    }
  })
  await p.press(button('Cancel'))
  expect(id === running.id && p.find(button('Cancelling…'))?.disabled, 'wrong cancellation')
  await p.post('job.changed', { ...running, status: 'cancelled', finishedAt: Date.now() })
  expect(p.find({ label: 'Restore cancelled' }) && !p.find(button('Cancel')), 'still running')
  clean(p)
})

test('connection reuses verification and switches to a new URL safely', async () => {
  const urls: string[] = []
  const p = await open('fresh', {
    'status.get': ok({ ...ready, repo: null }),
    'repo.checkVisibility': input => {
      urls.push(input.repoUrl)
      return ok({ visibility: 'auth_required' as const, checkedAt: 1, detail: null })
    }
  })
  await p.post('status.changed', ready)
  expect(urls.length === 1 && p.find(save)?.disabled === false, 'connection lost verification')
  const url = 'https://git.example.com/me/other.git'
  await p.post('status.changed', { ...ready, repo: { ...ready.repo!, url } })
  expect(urls.length === 2 && urls[1] === url && p.find(restoreBot)?.disabled === false, 'new URL unchecked')
  clean(p)
})

test('invalid folder settings do not hide a valid private repository', async () => {
  const p = await open('fresh', {
    'status.get': ok({ ...ready, repo: null, settingsIssues: [
      { path: '$.backupParentDir', message: 'Choose a full path.' },
      { path: '$.orcaCliPath', message: 'Choose the Orca program.' }
    ] })
  })
  await p.press(attention)
  const tree = JSON.stringify(p.tree())
  expect(tree.includes(ready.repo!.url) && tree.includes('Private or missing'), tree)
  expect(tree.includes('Backup folder location') && tree.includes('Orca CLI path') && !tree.includes('$.'), tree)
  clean(p)
})

test('opening Check setup preserves refresh errors', async () => {
  const message = 'Git could not sign in.'
  const p = await open('error', {
    'status.get': { ok: false, error: { code: 'git_failed', message, retryable: true } }
  })
  expect(p.find({ text: message }) && p.find({ text: 'Git' }), 'missing refresh error or diagnosis')
  clean(p)
})

test('saved workspace bots retain the project and leave settings and tools untouched', async () => {
  const source = { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/fern' } as const
  const requests: PlanRequest[] = []
  const p = await open('ready', {
    'status.get': ok({ ...ready, bots: [{ ...ready.bots[0], source }] }),
    'plan.createForBot': ({ request }) => {
      requests.push(request)
      return ok({ plan: { ...plan, request }, digest })
    }
  })
  await p.press(save)
  const request = requests[0]
  expect(request.kind === 'save' && request.bots[0].manifest === null &&
    JSON.stringify(request.bots[0].source) === JSON.stringify(source), 'binding changed')
  clean(p)
})

test('unreported saved destinations require a deliberate choice', async () => {
  const p = await open('settings', { 'status.get': ok({ ...ready, bots: [
    { name: 'Fern', slug: 'fern', orcaId: 'b1', state: 'in_sync', detail: null }
  ] }) })
  await p.toggle(advanced)
  await p.toggle({ label: /Bot · Fern/ })
  expect(p.find(button('Preview Save'))?.disabled, 'silently defaulted to private')
  await p.press(button('Use private repository'))
  expect(p.find(button('Preview Save'))?.disabled === false, 'cannot choose private')
  clean(p)
})

test('new bots can save URL and command tools without a replacement warning', async () => {
  const requests: PlanRequest[] = []
  const p = await open('settings', {
    'status.get': ok({ ...ready, bots: [{ ...ready.bots[0], slug: null }] }),
    'plan.create': request => {
      requests.push(request)
      return ok({ digest, plan: { ...plan, request } })
    }
  })
  await p.toggle(advanced)
  await p.toggle({ label: /Bot · Fern/ })
  await p.type({ label: 'Agent' }, 'claude')
  await p.type({ label: 'Purpose (optional)' }, 'Tend plants')
  await p.press(button('Add URL tool'))
  await p.type({ label: 'Tool name' }, 'notes')
  await p.type({ label: 'Tool URL' }, 'https://example.com/tools')
  await p.press(button('Add command tool'))
  await p.type(p.findAll({ label: 'Tool name' })[1], 'calendar')
  await p.type({ label: 'Tool command' }, 'calendar --token keep-this-hidden')
  await p.press(button('Preview Save'))
  expect(!requests.length, 'credential passed to worker')
  await p.type({ label: 'Tool command' }, 'calendar', { replace: true })
  await p.press(button('Preview Save'))
  const request = requests[0]
  expect(request.kind === 'save' && request.bots[0].manifest?.tools.length === 2, 'tools missing')
  expect(!JSON.stringify(p.tree()).includes('will be replaced'), 'misleading warning')
  clean(p)
})

test('settings changes ask for a fresh check without a danger alert', async () => {
  const p = await open()
  await settings.set('backupParentDir', '/tmp/projects')
  await p.settled()
  expect(p.find({ text: /Settings changed/ }) && !p.find({ type: 'Callout' }), 'wrong settings notice')
  await p.press(button('Refresh'))
  expect(!p.find({ text: /Settings changed/ }), 'notice remained')
  clean(p)
})

test('a remembered doctor tab opens Check setup and runs the check', async () => {
  let runs = 0
  const p = await open('error', {
    'doctor.run': () => {
      runs++
      return scenarios.error.requests['doctor.run']
    }
  })
  expect(p.valueOf(tabs) === 'settings' && p.find({ type: 'Tab', label: 'Settings' }), 'tab lost')
  expect(runs === 1 && p.find({ type: 'Heading', text: 'Check setup' }) && p.find({ text: 'Git' }), 'check did not run')
  expect(!/Doctor|workspace blueprint|Projects\s+folder/.test(JSON.stringify(p.tree())), 'old name visible')
  clean(p)
})

test('a contributor without a private repository can preview and approve a bot blueprint import', async () => {
  const requests: PlanRequest[] = []
  const starts: string[] = []
  const p = await open('contributor-blueprints', {
    'repo.checkVisibility': () => { throw new Error('nothing to check') },
    'plan.create': request => {
      requests.push(request)
      return ok({ plan: importPlan, digest })
    },
    'job.start': input => {
      starts.push(input.planDigest)
      return ok({ ...running, kind: 'import-blueprint' as const })
    }
  })
  expect(p.find({ text: 'Not configured' }) && p.find(button('Open Settings')) && !p.find(repoField),
    'missing unconfigured notice or inline form shown')
  await p.press(button('Preview import'))
  expect(JSON.stringify(requests) === JSON.stringify([{ kind: 'import-blueprint', repoUrl: blueprint.repoUrl,
    baseRef: blueprint.baseRef, botSlug: blueprint.botSlug }]), 'wrong import request')
  expect(p.find({ type: 'Heading', text: 'Review bot blueprint import' }) && !p.find({ text: 'Set up sync' }) &&
    !p.find({ text: 'Not configured' }), 'wrong review')
  const tree = JSON.stringify(p.tree())
  for (const text of [blueprint.repoUrl, 'SOUL.md', 'calendar serve', 'memory stays on this computer']) {
    expect(tree.includes(text), 'missing ' + text)
  }
  expect(!starts.length && p.find(apply)?.disabled, 'applied without approval')
  await p.toggle(approve)
  expect(p.find(apply)?.disabled, 'trust required')
  await p.toggle(trust)
  await p.press(apply)
  expect(starts.length === 1 && starts[0] === digest, 'import not started')
  expect(p.find({ label: 'Bot blueprint import in progress' }), 'missing progress')
  await p.select(tabs, 'restore')
  expect(p.find(button('Preview import'))?.disabled, 'second import allowed while running')
  clean(p)
})

test('importing a bot blueprint always needs trust, even when Orca must create the bot first', async () => {
  const p = await open('contributor-blueprints', {
    'plan.create': ok({ digest, plan: { ...importPlan, actions: [{ ...plan.actions[1], botSlug: 'otto' }] } })
  })
  await p.press(button('Preview import'))
  await p.toggle(approve)
  expect(p.find(trust) && p.find(apply)?.disabled, 'trust skipped')
  await p.press(button('Back'))
  await p.select(tabs, 'restore')
  expect(p.find({ label: /Create Fern in Orca/ }), 'missing manual step')
  clean(p)
})

test('hand edits in the backup folder are explained and never block Save', async () => {
  for (const state of ['dirty', 'diverged'] as const) {
    const p = await open('backup-folder-edited', {
      'status.get': ok({ ...dirtyFolder, backupFolder: { ...dirtyFolder.backupFolder!, state } })
    })
    expect(p.find({ text: dirtyFolder.backupFolder!.path }) && p.find({ text: dirtyFolder.backupFolder!.detail }) &&
      p.find({ label: 'Your edits are left untouched' }) && p.find({ text: /git commit and then git push/ }), 'missing warning')
    expect(!p.find(button('Preview folder update')), 'wrong folder action')
    await p.select(tabs, 'sync')
    expect(p.find(attention) && p.find(save)?.disabled === false, 'wrong actions')
    clean(p)
  }
})

test('a missing or outdated backup folder can be previewed, other states cannot', async () => {
  const expected: Record<BackupFolderState, [label: string, action: string | null]> = {
    not_created: ['Not cloned yet', 'Preview folder setup'], behind: ['Update available', 'Preview folder update'],
    up_to_date: ['Synced', null], dirty: ['Has local edits', null],
    diverged: ['Differs from online copy', null], conflict: ['Folder conflict', null]
  }
  for (const state of Object.keys(expected) as BackupFolderState[]) {
    const [label, action] = expected[state]
    let kind = ''
    const p = await open('ready', {
      'status.get': ok({ ...ready, backupFolder: { ...dirtyFolder.backupFolder!, state } }),
      'plan.create': request => {
        kind = request.kind
        return ok({ plan: folderPlan, digest })
      }
    })
    await p.select(tabs, 'settings')
    expect(p.find({ type: 'Badge', text: label }), 'missing ' + label)
    expect(!!p.find(button('Preview folder setup')) === (action === 'Preview folder setup') &&
      !!p.find(button('Preview folder update')) === (action === 'Preview folder update'), 'wrong action for ' + state)
    if (action) {
      await p.press(button(action))
      expect(kind === 'connect' && p.find({ text: /never overwrites your edits/ }) &&
        p.find({ text: folderPlan.actions[0].paths[0] }) && p.find(apply)?.disabled, 'unclear folder review')
    }
    clean(p)
  }
})

/** Opens the workspace sharing options for the current bot. */
async function choose(p: TestPanel) {
  await p.select({ label: 'Project' }, 'p2')
  expect(!p.find({ label: 'Short name' }), 'options expanded by default')
  await p.toggle(options)
}

test('a bot can be published to a project without a private repository', async () => {
  const requests: PlanRequest[] = []
  const starts: string[] = []
  const p = await open('share-bot', {
    'status.get': ok({ ...sharer, settingsIssues: [{ path: '$.backupParentDir', message: 'Choose a full path.' }] }),
    'repo.checkVisibility': () => { throw new Error('nothing to check') },
    'plan.createForBot': ({ request, workspaceId, orcaBotId }) => {
      expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong share target')
      requests.push(request)
      return ok({ plan: { ...publishPlan, request }, digest })
    },
    'job.start': input => {
      starts.push(input.planDigest)
      return ok({ ...running, kind: 'publish-blueprint' as const })
    }
  })
  const publish = button('Share Fern')
  expect(p.find(publish)?.disabled === false && !p.find(save), 'single workspace not selected')
  await choose(p)
  expect(p.valueOf({ label: 'Short name' }) === 'fern' && p.valueOf({ label: 'Project branch' }) === 'main', 'not filled in')
  await p.type({ label: 'Short name' }, 'Fern Bot', { replace: true })
  expect(p.find(publish)?.disabled && p.find({ text: /lowercase letters/ }), 'bad short name allowed')
  await p.type({ label: 'Short name' }, 'fern', { replace: true })
  await p.press(publish)
  expect(JSON.stringify(requests) === JSON.stringify([publishPlan.request]), JSON.stringify(requests))
  expect(p.find({ type: 'Heading', text: 'Review bot blueprint publish' }) && !p.find({ text: 'Set up sync' }), 'wrong review')
  const tree = JSON.stringify(p.tree())
  for (const text of [...Object.values(publishPlan.workspacePublications[0]).filter(item => item !== 'moon-garden'),
    'SOUL.md', 'bot.json', 'MEMORY.md', 'never published']) expect(tree.includes(text), 'missing ' + text)
  await p.toggle(approve)
  expect(!starts.length && p.find(apply)?.disabled, 'trust required')
  await p.toggle(trust)
  await p.press(apply)
  expect(starts.length === 1 && starts[0] === digest, 'publish not started')
  expect(p.find({ label: 'Bot blueprint publish in progress' }) && p.find(publish)?.disabled, 'second publish allowed while running')
  const prUrl = 'https://git.example.com/team/moon-garden/pull/7'
  await p.post('job.changed', { ...running, kind: 'publish-blueprint', status: 'succeeded', finishedAt: Date.now(),
    publications: [{ botSlug: 'fern', branch: 'menagerie/fern-abcdef', commit: 'f'.repeat(40), prUrl }] })
  expect(p.find({ type: 'Link' })?.props.href === prUrl, 'missing pull request')
  clean(p)
})

test('publishing ignores private repository privacy and keeps the form after Back', async () => {
  const requests: PlanRequest[] = []
  const p = await open('share-bot-connected', {
    'status.get': ok({ ...ready, localBots: sharer.localBots,
      localProjects: [{ ...sharer.localProjects![0], baseRef: null }] }),
    'repo.checkVisibility': ok({ visibility: 'public', detail: null, checkedAt: 1 }),
    'plan.createForBot': ({ request, workspaceId, orcaBotId }) => {
      expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong share target')
      requests.push(request)
      return ok({ plan: { ...publishPlan, request }, digest })
    }
  })
  expect(p.find(save)?.disabled, 'save should stay blocked')
  await choose(p)
  expect(p.valueOf({ label: 'Project branch' }) === 'main', 'no default branch')
  await p.type({ label: 'Project branch' }, 'two words', { replace: true })
  await p.press(button('Share Fern'))
  expect(!requests.length && p.find({ text: /name of a branch/ }), 'bad branch sent')
  await p.type({ label: 'Project branch' }, 'develop', { replace: true })
  await p.type({ label: 'Purpose (optional)' }, ' Tend plants ')
  await p.press(button('Share Fern'))
  const [request] = requests
  expect(request.kind === 'publish-blueprint' && request.baseRef === 'develop' &&
    request.bot.manifest?.purpose === 'Tend plants', 'wrong publish request')
  await p.press(button('Back'))
  await p.toggle(options)
  expect(p.valueOf({ label: 'Project branch' }) === 'develop', 'form lost')
  clean(p)
})

test('shared settings are only replaced when the user asks, whatever the local checkout shows', async () => {
  const requests: PlanRequest[] = []
  const p = await open('share-bot', {
    'plan.createForBot': ({ request, workspaceId, orcaBotId }) => {
      expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong share target')
      requests.push(request)
      return ok({ plan: { ...publishPlan, request, workspacePublications: [], actions: [] }, digest })
    }
  })
  const replace = { label: 'Replace saved settings' }
  await choose(p)
  await p.press(button('Share Fern'))
  expect(p.find({ text: /nothing to publish/ }) && !p.find(apply), 'empty publish can be applied')
  expect(p.find({ text: /settings and tools stay the same/ }), 'kept settings not explained')
  await p.press(button('Back'))
  await p.toggle(options)
  await p.toggle(replace)
  await p.press(button('Share Fern'))
  expect(!p.find({ text: /settings and tools stay the same/ }), 'wrong promise')
  await p.press(button('Back'))
  await p.toggle(options)
  await p.type({ label: 'Project branch' }, 'other', { replace: true })
  expect(!p.valueOf(replace), 'choice carried over to another branch')
  await p.press(button('Share Fern'))
  const choices = requests.map(request => request.kind === 'publish-blueprint' && request.bot.replaceSettings)
  expect(JSON.stringify(choices) === '[false,true,false]', JSON.stringify(choices))
  clean(p)
})

test('sharing explains what is missing when there is no bot or project', async () => {
  const p = await open('share-bot', { 'status.get': ok({ ...sharer, localProjects: [] }) })
  expect(p.find({ text: /first add a project/ }) && !p.find(button('Share Fern')), 'missing help')
  clean(p)
  const q = await open('not-bot')
  expect(q.find({ text: 'Open a bot in Orca to sync it.' }) && !q.find(save), 'missing bot help')
  await q.press(button('Open Restore'))
  expect(q.valueOf(tabs) === 'restore', 'restore inaccessible')
  clean(q)
})

test('Sync replaces Save and shows only the current bot and destinations', async () => {
  for (const scenario of ['legacy-save', 'legacy-checklist', 'share-bot-connected'] as const) {
    const p = await open(scenario)
    if (scenario === 'legacy-checklist') {
      expect(p.valueOf(tabs) === 'restore' && p.find({ text: 'After restoring or importing' }), 'checklist lost')
      await p.select(tabs, 'sync')
    }
    expect(p.valueOf(tabs) === 'sync' && p.findAll({ type: 'Tab' }).map(tab => tab.label).join() === 'Sync,Restore,Settings',
      'legacy navigation')
    expect(p.find({ type: 'Heading', text: 'Fern' }) && !p.find({ type: 'Select', label: 'Bot' }) &&
      !p.find({ type: 'Input' }) && p.find(button('Refresh')), 'bot is editable or missing')
    const tree = JSON.stringify(p.tree())
    expect(!/Connected|Backup folder|Needs attention|Changes|Project bot blueprints/.test(tree), tree)
    expect(tree.includes('Private backup · private') && p.find(save), 'private option missing')
    if (scenario === 'share-bot-connected') expect(tree.includes(blueprint.projectName), 'project missing')
    clean(p)
  }
})

test('first save uses focused bot defaults in empty and generated-only private repositories', async () => {
  for (const headCommit of [null, ready.repo!.headCommit]) {
    const requests: PlanRequest[] = []
    const p = await open('ready', {
      'status.get': ok({ ...ready, repo: { ...ready.repo!, headCommit }, bots: [] }),
      'bot.current': ok({ ...fern, bot: { ...fern.bot, suggestedSlug: 'my-fern', agent: 'codex' } }),
      'plan.createForBot': ({ workspaceId, orcaBotId, request }) => {
        expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong save target')
        requests.push(request)
        return ok({ plan: { ...plan, request }, digest })
      }
    })
    expect(p.find(restoreBot)?.disabled && p.find({ text: /Orca defaults/ }), 'first save state')
    await p.press(save)
    const [request] = requests
    expect(request.kind === 'save' && !request.projects.length && request.bots.length === 1 &&
      request.bots[0].orcaBotId === 'b1' && request.bots[0].slug === 'my-fern' &&
      request.bots[0].source.kind === 'private' && request.bots[0].manifest?.agent === 'codex' &&
      request.bots[0].manifest.purpose === null, 'wrong first save')
    clean(p)
  }
})

test('single restore uses the saved slug and shows worker focus changes verbatim', async () => {
  const message = 'Selected bot changed since preview. Preview again.'
  const p = await open('ready', {
    'bot.current': input => ok(input.workspaceId === 'B' ? otto : fern),
    'status.get': ok({ ...ready, bots: [{ ...ready.bots[0], slug: 'original' }] }),
    'plan.createForBot': ({ workspaceId, orcaBotId, request }) => {
      expect(workspaceId === 'A' && orcaBotId === 'b1' && request.kind === 'restore' &&
        !request.projectSlugs.length && request.botSlugs.join() === 'original' && !request.cloneRoot, 'wrong restore')
      return ok({ plan: { ...plan, request }, digest })
    },
    'job.start': { ok: false, error: { code: 'plan_stale', message, retryable: true } }
  })
  await p.press(restoreBot)
  await p.toggle(approve)
  await p.toggle(trust)
  await p.press(apply)
  expect(p.find({ text: message }) && !p.find(apply), 'lost stale message')
  await workspace(p, 'B')
  expect(p.find(button('Save Otto')) && p.find({ text: message }), 'trailing event erased the stale message')
  await workspace(p, 'A')
  expect(p.find(save) && !p.find({ text: message }), 'stale message survived a second switch')
  clean(p)
})

const otto = { ...fern, workspaceId: 'B', bot: { ...fern.bot, orcaBotId: 'b2', name: 'Otto', suggestedSlug: 'otto' } }
function workspace(p: TestPanel, workspaceId: string) {
  return p.emit('workspace.changed', { context: { workspaceId, branch: 'main', displayName: 'Bot', terminals: [{ id: 't' }] } })
}

test('terminal changes leave approval intact, switching bots clears it even for an identical digest', async () => {
  let reads = 0
  const p = await open('ready', {
    'bot.current': input => {
      reads++
      return ok(input.workspaceId === 'B' ? otto : fern)
    }
  })
  await p.press(save)
  await p.toggle(approve)
  await p.toggle(trust)
  await workspace(p, 'A')
  expect(reads === 1 && p.valueOf(approve) && p.valueOf(trust), 'terminal churn reset approval')
  await workspace(p, 'B')
  expect(!p.find(apply) && !p.find(save) && p.find(button('Save Otto')), 'wrong bot after switch')
  await p.press(button('Save Otto'))
  expect(!p.valueOf(approve) && !p.valueOf(trust), 'approval crossed workspaces')
  await p.press(button('Back'))
  await p.setVisible(false)
  await p.setVisible(true)
  expect(reads === 3, 'missing visibility recheck')
  clean(p)
})

test('late scoped plans and bot lookups cannot replace the new workspace', async () => {
  let resolvePlan!: () => void
  let resolveBot!: () => void
  let planStarted!: () => void
  let lookupStarted!: () => void
  const planning = new Promise<void>(resolve => { planStarted = resolve })
  const looking = new Promise<void>(resolve => { lookupStarted = resolve })
  const p = await open('ready', {
    'plan.createForBot': async () => {
      planStarted()
      await new Promise<void>(resolve => { resolvePlan = resolve })
      return ok({ plan, digest })
    },
    'bot.current': async ({ workspaceId }) => {
      if (workspaceId === 'A') {
        lookupStarted()
        await new Promise<void>(resolve => { resolveBot = resolve })
      }
      return ok(workspaceId === 'B' ? otto : fern)
    }
  })
  const pending = p.press(save)
  await planning
  const switched = workspace(p, 'B')
  resolvePlan()
  await Promise.all([switched, pending])
  expect(p.find(button('Save Otto')) && !p.find(apply), 'late plan displayed')
  const back = workspace(p, 'A')
  await looking
  // Allow Orca to draw the intermediate state while the mock host is still waiting.
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(p.find({ text: 'Checking bot…' }) && !p.find(button('Save Otto')), 'stale bot while checking')
  const again = workspace(p, 'B')
  resolveBot()
  await Promise.all([back, again])
  expect(p.find(button('Save Otto')) && !p.find(save), 'late lookup displayed')
  clean(p)
})

test('a workspace mismatch never falls back to a local bot and retry checks again', async () => {
  let retry = false
  const p = await open('share-bot-connected', { 'bot.current': () => ok(retry ? otto : fern) })
  await workspace(p, 'B')
  expect(p.find({ text: 'Menagerie could not tell which bot is open.' }) && !p.find(save), 'mismatch ignored')
  retry = true
  await p.press(button('Try again'))
  expect(p.find(button('Save Otto')), 'retry failed')
  clean(p)
})

test('Check setup refreshes status and keeps connection and changes visible if diagnostics fail', async () => {
  let reads = 0
  let checks = 0
  let verified = 0
  const p = await open('settings', {
    'repo.checkVisibility': () => {
      verified++
      return scenarios.ready.requests['repo.checkVisibility']()
    },
    'status.get': () => {
      reads++
      return ok({ ...dirtyFolder, configIssues: [{ path: 'repo', message: 'Broken config' }] })
    },
    'doctor.run': () => {
      expect(verified === checks + 2, 'diagnostics started before refresh completed')
      return ++checks === 1
        ? { ok: false, error: { code: 'io_failed', message: 'Check failed', retryable: true } }
        : scenarios.settings.requests['doctor.run']
    }
  })
  await p.press(button('Check setup'))
  expect(reads === 2 && checks === 1 && p.find({ text: 'Check failed' }) && p.find({ label: 'Needs attention' }) &&
    p.find({ text: 'Broken config' }) && p.find({ text: 'Connected' }) && p.find({ text: 'Backup folder' }) &&
    p.find({ text: 'Changes' }) && p.find(repoField), 'incomplete Settings')
  await p.press(button('Check setup'))
  expect(reads === 3 && checks === 2 && p.find({ text: 'System checks' }) && p.find(button('Re-check')), 'no report')
  await p.select(tabs, 'sync')
  expect(p.find(attention) && p.find(save)?.disabled && p.find(restoreBot)?.disabled, 'config issue ignored')
  clean(p)
})

test('an explicit empty workspace rejects a worker reply naming a bot', async () => {
  const p = await open()
  await p.emit('workspace.changed', { context: null })
  expect(p.find(button('Try again')) && !p.find(save) && !p.find(restoreBot), 'null workspace reused the previous bot')
  clean(p)
})

test('a missing saved source cannot silently switch the bot to private', async () => {
  const p = await open('ready', {
    'status.get': ok({ ...ready, bots: [{ slug: 'fern', orcaId: 'b1', name: 'Fern', state: 'unknown', detail: null }] })
  })
  expect(p.find(save)?.disabled && p.find(attention), 'implicit destination change')
  clean(p)
})

test('configuration issues allow connection and folder previews with verified private access', async () => {
  for (const connected of [false, true]) {
    const p = await open('settings', {
      'status.get': ok({ ...ready, repo: connected ? ready.repo : null,
        configIssues: [{ path: 'repo', message: 'Broken config' }],
        backupFolder: { ...dirtyFolder.backupFolder!, state: 'behind' } }),
      'plan.create': request => {
        expect(request.kind === 'connect', 'wrong preview request')
        return ok({ plan: folderPlan, digest })
      }
    })
    const action = button(connected ? 'Preview folder update' : 'Preview connection')
    expect(p.find({ text: 'Broken config' }) && p.find(action)?.disabled === false, 'connection blocked')
    await p.press(action)
    expect(p.find(apply)?.disabled, 'connection skipped review')
    clean(p)
  }
})

test('Restore waits for a running job without suggesting backup repairs', async () => {
  const p = await open('running-job')
  await p.select(tabs, 'restore')
  expect(p.find({ text: /Wait for the current job/ }) && !p.find(button('Check private backup · Open Settings')),
    'healthy backup shown as broken')
  clean(p)
})

test('an unidentified workspace can still be reported as a non-bot worktree', async () => {
  const p = await open('ready', {
    'bot.current': ok({ kind: 'not_bot', workspaceId: 'project', reason: 'not_bot_workspace' })
  })
  expect(p.find({ text: 'Open a bot in Orca to sync it.' }), 'initial worktree misidentified')
  await p.emit('workspace.changed', { context: null })
  expect(p.find(button('Open Restore')) && !p.find(button('Try again')), 'non-bot worktree shown as unavailable')
  clean(p)
})
