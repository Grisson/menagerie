import { settings } from 'orca'
import { mockHost, mount, test, type MockRequests, type TestPanel } from 'orca/testing'
import * as panel from './panel.tsx'
import scenarios, { blocked, blueprint, contributor, dirtyFolder, fern, ok, ready, restore, running, sharer,
  succeeded } from './panel.check.ts'
import type { MenagerieSettings, PlanRequest } from './core/model.ts'
import type { BackupFolderState } from './protocol.ts'

// Orca's Node test renderer schedules each draw with setImmediate.
declare function setImmediate(callback: () => void): void

function expect(condition: unknown, detail: string) {
  if (!condition) throw new Error(detail)
}

function clean(p: TestPanel) {
  expect(!/I (?:approve|trust)|Apply[ ]changes|Preview/.test(JSON.stringify(p.tree())), 'approval step shown')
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
const restoreProjects = button('Restore projects')
const projects = { type: 'Collapsible', label: 'Projects' }
const blueprints = { type: 'Collapsible', label: 'Project bot blueprints' }
const saveSelected = button('Save selected')
const importOtto = button('Import Otto')
const setupLink = button('Set up private backup · Open Settings')
const attention = button('Setup needs attention · Open Settings')
const save = button('Save Fern')
const restoreBot = button('Restore Fern')
const options = { type: 'Collapsible', label: 'Options' }
const advanced = { type: 'Collapsible', label: 'Advanced save' }

const repoField = { label: 'Private backup repo URL' }
const cloneField = { label: 'Folder for cloned projects' }

test('fresh setup shows unconfigured notice on Sync, configures in Settings and auto-connects with manual retry', async () => {
  const kinds: string[] = []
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
    'job.run': request => {
      kinds.push(request.kind)
      return ok({ ...running, id: 'job' + kinds.length, kind: request.kind })
    }
  })
  expect(p.find(setupLink), 'missing unconfigured notice')
  expect(!p.find(repoField) && !p.find({ label: 'Backup folder location' }) && !p.find(button('Save settings')),
    'inline backup configuration shown on Sync')
  expect(!p.find(button('Connect')), 'connection offered before configuring URL')
  expect(p.find(button('Share Fern')) && !p.find(importOtto), 'sharing hidden')
  await p.press(setupLink)
  expect(p.valueOf(tabs) === 'settings' && p.find(repoField) && p.find({ label: 'Backup folder location' }) &&
    p.find({ label: 'Orca CLI path' }), 'Settings fields missing after Open Settings')
  expect(p.find({ text: /Saving a private repository address confirms it is private and connects or clones it automatically/ }),
    'missing auto-connect note')
  await p.type(repoField, ' ' + ready.repo!.url + ' ')
  await p.type({ label: 'Backup folder location' }, '  ')
  await p.press(button('Save settings'))
  expect(reads === 2 && saves.length === 1 && saves[0].privateRepoUrl === ready.repo!.url &&
    saves[0].backupParentDir === null && saves[0].orcaCliPath === null, 'wrong settings or refresh')
  expect(p.find({ text: 'Settings saved.' }), 'missing confirmation')
  expect(kinds.join() === 'connect' && p.find({ label: 'Connection in progress' }) &&
    p.valueOf(tabs) === 'settings' && p.find(button('Connect'))?.disabled, 'auto-connect not started in place')
  await p.post('job.changed', { ...running, kind: 'connect', status: 'failed', finishedAt: Date.now(),
    progress: null, error: { code: 'git_failed', message: 'Network error.', retryable: true } })
  await p.select(tabs, 'sync')
  expect(!p.find({ text: 'Not configured' }) && !p.find(repoField) && p.find(button('Finish setup')),
    'configured Sync state not updated')
  await p.press(button('Finish setup'))
  expect(p.find({ text: ready.repo!.url }), 'configured URL missing')
  expect(p.find({ text: /Use a private repository.*Connecting or saving confirms that it is/ }), 'missing privacy note')
  await p.press(button('Connect'))
  expect(kinds.join() === 'connect,connect' && p.find({ label: 'Connection in progress' }) &&
    p.valueOf(tabs) === 'settings' && p.find(button('Connect'))?.disabled, 'manual Connect fallback failed')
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
    !p.find(button('Connect')) && !p.find(repoField), 'Sync did not return to unconfigured notice')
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
    'job.run': request => {
      requests.push(request)
      return ok(running)
    }
  })
  expect(p.find(projects) && !p.find(cloneField) && !p.find(restoreProjects), 'projects not collapsed')
  await p.toggle(projects)
  expect(p.find(cloneField) && p.find(restoreProjects)?.disabled, 'folder required')
  await p.type(cloneField, '  ')
  expect(p.find(restoreProjects)?.disabled, 'blank folder accepted')
  await p.type(cloneField, 'Code', { replace: true })
  await p.press(restoreProjects)
  expect(!requests.length && p.find({ text: /Enter a full path/ }), 'relative folder sent')
  await p.type(cloneField, '~/Code ', { replace: true })
  await p.press(restoreProjects)
  const request = requests[0]
  expect(request.kind === 'restore' && request.cloneRoot === '~/Code' &&
    request.projectSlugs.join() === 'teapot' && !request.botSlugs.length, 'wrong clone destination')
  await p.post('status.changed', ready)
  if (!p.find(restoreProjects)) await p.toggle(projects)
  expect(!p.find(cloneField) && p.find(restoreProjects)?.disabled === false, 'existing project blocked')
  await p.press(restoreProjects)
  expect(requests[1].kind === 'restore' && requests[1].cloneRoot === null, 'stale clone path')
  clean(p)
})

test('public and unknown repositories block saves and restores', async () => {
  for (const visibility of ['public', 'unknown'] as const) {
    const p = await open('ready', {
      'repo.checkVisibility': ok({ visibility, detail: null, checkedAt: 1 })
    })
    expect(p.find(save)?.disabled && !p.find(restoreBot) && p.find(attention), 'private actions enabled')
    await p.select(tabs, 'restore')
    expect(!p.find(projects) && !p.find(restoreBot), 'restore enabled')
    clean(p)
  }
})

test('restore honors clone selection, starts once in place and keeps its manual steps after a reload', async () => {
  const requests: PlanRequest[] = []
  const p = await open('ready', {
    'status.get': ok(restore),
    'job.runForBot': ({ workspaceId, orcaBotId, request }) => {
      expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong focus')
      requests.push(request)
      return ok(running)
    }
  })
  await p.select(tabs, 'restore')
  expect(p.find({ text: 'Bot' }) && p.find({ type: 'Heading', text: 'Fern' }) && !p.find({ type: 'Select' }), 'missing read-only bot')
  await p.toggle(projects)
  expect(!p.find({ label: /Bot ·/ }), 'bot checkbox offered')
  await p.toggle({ label: /Clone project/ })
  expect(!p.find(cloneField), 'folder shown for bot only')
  await p.press(restoreBot)
  const [req] = requests
  expect(requests.length === 1 && req.kind === 'restore' && req.cloneRoot === null && !req.projectSlugs.length &&
    req.botSlugs.join() === 'fern' && !req.overwrite, 'wrong selection')
  expect(p.valueOf(tabs) === 'restore' && p.find({ type: 'Progress' }) && p.find(button('Cancel')), 'no progress in place')
  expect(!p.find(restoreProjects) && !p.find(restoreBot), 'second restore allowed while running')
  const step = { type: 'Checkbox', label: /Create Fern in Orca with the Claude agent/ }
  const finished = succeeded({ subject: 'Fern', steps: [{ botSlug: 'fern', summary: 'Create Fern in Orca with the Claude agent.' }] })
  await p.post('job.changed', finished)
  expect(p.find({ label: 'Fern · Restore complete' }) && p.find({ label: 'Your turn' }) &&
    p.findAll(step).length === 1, 'missing bot step')
  clean(p)
  const q = await open('restore-missing', { 'status.get': ok({ ...restore, job: finished }) })
  expect(q.findAll(step).length === 1, 'manual step lost after a reload')
  clean(q)
})

test('secret conflicts display only location and rule, never matching contents', async () => {
  const p = await open('secret-blocked', { 'status.get': ok({ ...restore, job: blocked([
    { path: 'bots/fern/MEMORY.md', message: 'Line 8 · Possible secret (API key) = keep-this-hidden' }
  ]) }) })
  const tree = JSON.stringify(p.tree())
  expect(tree.includes('MEMORY.md') && tree.includes('Line 8') && tree.includes('API key'), tree)
  expect(!tree.includes('keep-this-hidden') && p.find({ text: 'Nothing was changed.' }), 'unsafe result')
  expect(p.find({ type: 'Callout' })?.props.tone === 'danger', 'missing block banner')
  clean(p)
})

test('a blocked job explains every problem and says nothing was changed', async () => {
  const p = await open('conflict')
  expect(p.find({ label: 'Restore failed' }) && p.find({ text: 'Nothing was changed.' }), 'missing outcome')
  expect(p.find({ text: 'SOUL.md' }) && p.find({ text: /different repository/ }), 'missing conflict')
  expect(p.findAll({ type: 'Callout' }).length === 2, 'problem repeated')
  clean(p)
})

test('a job that fails partway keeps its pull requests and never claims nothing was changed', async () => {
  const p = await open('save-failed-partway')
  expect(p.find({ label: 'Save failed' }) && p.find({ text: 'Could not upload your backup.' }), 'missing error')
  expect(p.find({ type: 'Link' })?.props.href === 'https://git.example.com/me/teapot/pull/3', 'pull request lost')
  expect(!/Nothing was changed/.test(JSON.stringify(p.tree())), 'false claim')
  clean(p)
})

test('a finished job shows its changes, warnings and steps with credentials hidden', async () => {
  const p = await open('restore-complete')
  expect(p.find({ text: 'Create a local copy of Teapot' }) && p.find({ text: /Backup folder left alone/ }) &&
    p.find({ text: 'Create Fern in Orca with the Claude agent.' }), 'incomplete result')
  const note = 'Backup folder left alone. Check it.'
  await p.post('job.changed', succeeded({ warnings: [note, 'token=keep-this-hidden'], changes: ['token=keep-this-hidden'],
    steps: [{ botSlug: null, summary: 'token=keep-this-hidden' }] }, { progress: { completed: 1, total: 1, message: note } }))
  expect(p.findAll({ type: 'Text', text: note }).length === 1, 'note repeated')
  expect(!JSON.stringify(p.tree()).includes('keep-this-hidden'), 'credential shown')
  clean(p)
  const q = await open('save-up-to-date')
  expect(q.find({ label: 'Fern · Save complete' }) && q.find({ text: 'Everything is already up to date.' }) &&
    !q.find({ type: 'Callout' }), 'no-op not explained')
  await q.post('job.changed', succeeded({}, { kind: 'save', publications: [
    { botSlug: 'fern', branch: 'menagerie/fern-abcdef', commit: 'f'.repeat(40), prUrl: null }] }))
  expect(q.find({ text: /Open a pull request from menagerie\/fern-abcdef/ }), 'missing branch fallback')
  // Jobs saved by v0.3.0 have no outcome.
  const { outcome, ...old } = running
  await q.post('job.changed', { ...old, status: 'succeeded', finishedAt: 1, progress: null })
  await q.select(tabs, 'restore')
  expect(q.find({ label: 'Restore complete' }), 'old job not shown')
  clean(q)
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

test('saving a bot blueprint sends the chosen settings, warns inline, then links to the result', async () => {
  const requests: PlanRequest[] = []
  const p = await open('ready', {
    'job.run': request => {
      requests.push(request)
      return ok({ ...running, kind: request.kind })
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
  expect(p.find({ text: /replaces all saved settings and tools/ }), 'no replacement warning')
  expect(p.find({ text: /Anyone who can see it can read them. Memory stays private/ }), 'no sharing warning')
  await p.press(saveSelected)
  expect(p.valueOf(tabs) === 'settings' && p.find({ label: 'Save in progress' }), 'save not started in place')
  const request = requests[0]
  if (request.kind !== 'save') throw new Error('expected save')
  const { source, manifest } = request.bots[0]
  expect(request.projects[0].orcaRepoId === 'p1' && source.kind === 'workspace' &&
    source.path === '.menagerie/bots/fern' && manifest?.model === 'test' && manifest.effort === 'high' &&
    manifest.codeWork === 'workers' && manifest.questions === 'chat', 'wrong save request')
  const prUrl = 'https://git.example.com/me/teapot/pull/1'
  await p.post('job.changed', { ...running, kind: 'save', status: 'succeeded', finishedAt: Date.now(),
    publications: [{ botSlug: 'fern', branch: 'menagerie/fern-abcdef', commit: 'f'.repeat(40), prUrl }] })
  expect(p.find({ type: 'Link' })?.props.href === prUrl, 'missing pull request')
  clean(p)
})

test('large job results stay paged and live job messages stay bounded', async () => {
  const p = await open('restore-missing')
  await p.post('job.changed', succeeded({ changes: Array.from({ length: 100 }, (_, i) => 'change-' + i) }))
  expect(p.findAll({ text: /^change-/ }).length === 6, 'page too large')
  await p.press(button('Next'))
  expect(p.find({ text: 'change-6' }) && !p.find({ text: 'change-5' }), 'wrong page')
  await p.post('job.changed', blocked(Array.from({ length: 100 }, (_, i) => ({ path: 'file-' + i, message: 'Changed.' })), {}))
  expect(p.findAll({ type: 'Callout' }).length === 6, 'problems not paged')
  await p.post('job.changed', { ...running, progress: { completed: 1, total: null, message: 'Working'.repeat(10000) } })
  expect(p.find({ text: /Working/ }) && JSON.stringify(p.tree()).length < 16000, 'progress missing or too long')
  clean(p)
})

test('two quick clicks start only one job', async () => {
  let calls = 0
  let answer!: () => void
  let called!: () => void
  const calling = new Promise<void>(resolve => { called = resolve })
  const p = await open('ready', {
    'job.runForBot': async () => {
      calls++
      called()
      await new Promise<void>(resolve => { answer = resolve })
      return ok({ ...running, kind: 'save' as const })
    }
  })
  const first = p.press(save)
  await calling
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(p.find(save)?.disabled && !p.find(restoreBot), 'actions enabled while starting')
  answer()
  await first
  expect(calls === 1 && p.find({ label: 'Save in progress' }) && p.find(save)?.disabled && !p.find(restoreBot),
    'actions enabled while running')
  clean(p)
})

test('a job that finishes before its reply arrives is not shown as running again', async () => {
  let p!: TestPanel
  let posted = Promise.resolve()
  p = await open('ready', {
    'job.runForBot': async () => {
      // Waiting for the event would wait for this reply too.
      posted = p.post('job.changed', succeeded({ subject: 'Fern' }, { kind: 'save' }))
      await new Promise<void>(resolve => setImmediate(resolve))
      return ok({ ...running, kind: 'save' as const })
    }
  })
  await p.press(save)
  await posted
  expect(p.find({ label: 'Fern · Save complete' }) && !p.find(button('Cancel')), 'finished job shown as running')
  clean(p)
})

test('a refused job shows its error, starts nothing and can be tried again', async () => {
  let calls = 0
  const message = 'A job is already running.'
  const p = await open('restore-missing', {
    'job.run': () => ++calls === 1 ? { ok: false, error: { code: 'job_running', message, retryable: true } } : ok(running)
  })
  await p.toggle(projects)
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(restoreProjects)
  expect(p.find({ text: message }) && !p.find({ type: 'Progress' }) && p.valueOf(cloneField) === '~/Projects', 'wrong failure')
  await p.press(restoreProjects)
  expect(calls === 2 && !p.find({ text: message }) && p.find({ type: 'Progress' }), 'retry failed')
  clean(p)
})

test('new bots require only an agent, and a blank purpose is sent as null', async () => {
  const requests: PlanRequest[] = []
  const p = await open('settings', {
    'status.get': ok({ ...ready, bots: [{ ...ready.bots[0], slug: null, state: 'not_saved' }] }),
    'job.run': request => {
      requests.push(request)
      return ok(succeeded({}, { kind: request.kind }))
    }
  })
  await p.toggle(advanced)
  await p.toggle({ label: /Bot · Fern/ })
  await p.press(saveSelected)
  expect(!requests.length && p.find({ text: /Enter an agent for each bot/ }), 'invalid save sent')
  await p.type({ label: 'Agent' }, 'claude')
  await p.type({ label: 'Purpose (optional)' }, '-x')
  await p.press(saveSelected)
  expect(!requests.length && p.find({ text: /do not start it with a hyphen/ }), 'unsafe purpose sent')
  await p.type({ label: 'Purpose (optional)' }, '  ', { replace: true })
  await p.press(saveSelected)
  await p.type({ label: 'Purpose (optional)' }, ' Tend plants ', { replace: true })
  await p.press(saveSelected)
  const [request, typed] = requests
  expect(request.kind === 'save' && request.bots[0].source.kind === 'private' &&
    request.bots[0].manifest?.agent === 'claude' && request.bots[0].manifest.purpose === null && request.bots[0].slug === 'fern', 'wrong private save')
  expect(typed.kind === 'save' && typed.bots[0].manifest?.purpose === 'Tend plants', 'purpose not trimmed')
  clean(p)
})

test('restore waits for a click when reopened', async () => {
  let calls = 0
  const p = await open('restore-missing', {
    'job.run': () => {
      calls++
      return ok(running)
    }
  })
  expect(!calls && !p.find({ type: 'Progress' }), 'automatic restore')
  await p.toggle(projects)
  await p.type(cloneField, '~/Projects', { replace: true })
  await p.press(restoreProjects)
  expect(calls === 1 && p.find({ type: 'Progress' }), 'missing requested restore')
  clean(p)
})

test('plain URL and sign-in errors remain readable while credential values stay hidden', async () => {
  const url = 'Use a repository URL without a password or token.'
  const git = 'Git needs credentials. Sign in and try again.'
  const p = await open('ready', {
    'status.get': ok({ ...ready,
      settingsIssues: [{ path: '$.privateRepoUrl', message: url }],
      configIssues: [{ path: '$.projects[0].repoUrl', message: 'token=keep-this-hidden' }],
      job: { ...running, kind: 'connect', status: 'failed', finishedAt: Date.now(),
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
  const p = await open('restore-missing')
  await p.post('job.changed', blocked([{ path: 'SOUL.md', message: 'secret_detected line 12 password = keep-this-hidden' }]))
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
  expect(urls.length === 2 && urls[1] === url && p.find(save)?.disabled === false && !p.find(restoreBot), 'new URL unchecked')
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
    'job.runForBot': ({ request }) => {
      requests.push(request)
      return ok({ ...running, kind: request.kind })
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
  expect(p.find(saveSelected)?.disabled, 'silently defaulted to private')
  await p.press(button('Use private repository'))
  expect(p.find(saveSelected)?.disabled === false, 'cannot choose private')
  clean(p)
})

test('new bots can save URL and command tools without a replacement warning', async () => {
  const requests: PlanRequest[] = []
  const p = await open('settings', {
    'status.get': ok({ ...ready, bots: [{ ...ready.bots[0], slug: null }] }),
    'job.run': request => {
      requests.push(request)
      return ok(succeeded({}, { kind: request.kind }))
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
  await p.press(saveSelected)
  expect(!requests.length, 'credential passed to worker')
  await p.type({ label: 'Tool command' }, 'calendar', { replace: true })
  await p.press(saveSelected)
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

test('a contributor without a private repository imports a bot blueprint in one click', async () => {
  const requests: PlanRequest[] = []
  const p = await open('contributor-blueprints', {
    'repo.checkVisibility': () => { throw new Error('nothing to check') },
    'job.run': request => {
      requests.push(request)
      return ok({ ...running, kind: 'import-blueprint' as const })
    }
  })
  expect(p.find({ text: 'Not configured' }) && p.find(button('Open Settings')) && !p.find(repoField),
    'missing unconfigured notice or inline form shown')
  expect(p.find(blueprints) && !p.find(importOtto), 'blueprints not collapsed')
  await p.toggle(blueprints)
  const tree = JSON.stringify(p.tree())
  for (const text of [blueprint.repoUrl, ...blueprint.tools!, 'Only import from projects you trust.',
    'instructions, skills and tool commands']) expect(tree.includes(text), 'missing ' + text)
  await p.press(importOtto)
  expect(JSON.stringify(requests) === JSON.stringify([{ kind: 'import-blueprint', repoUrl: blueprint.repoUrl,
    baseRef: blueprint.baseRef, botSlug: blueprint.botSlug }]), 'wrong import request')
  expect(p.valueOf(tabs) === 'restore' && p.find({ label: 'Bot blueprint import in progress' }), 'missing progress')
  expect(p.find(importOtto)?.disabled, 'second import allowed while running')
  clean(p)
})

test('import cards always show the trust note, list every tool, and keep manual steps', async () => {
  const tools = Array.from({ length: 7 }, (_, i) => 'tool-' + i + ': run ' + i)
  const p = await open('contributor-blueprints', {
    'status.get': ok({ ...contributor, projectBlueprints: [{ ...blueprint, tools }] }),
    'job.run': ok(succeeded({ subject: 'Otto', steps: [{ botSlug: 'otto', summary: 'Create Otto in Orca.' }] },
      { kind: 'import-blueprint' }))
  })
  await p.toggle(blueprints)
  await p.press(button('Next'))
  expect(p.find({ text: tools[6] }), 'tool unreachable')
  await p.press(importOtto)
  expect(p.find({ type: 'Checkbox', label: /Create Otto in Orca/ }), 'missing manual step')
  clean(p)
  for (const none of [undefined, []]) {
    const { tools: _, ...bare } = blueprint
    const q = await open('contributor-blueprints', {
      'status.get': ok({ ...contributor, projectBlueprints: [none ? { ...bare, tools: none } : bare] })
    })
    await q.toggle(blueprints)
    expect(!q.find({ text: 'Tools it adds:' }) && q.find({ text: /Only import from projects you trust/ }), 'wrong empty tools')
    clean(q)
  }
})

test('hand edits in the backup folder are explained and never block Save', async () => {
  for (const state of ['dirty', 'diverged'] as const) {
    const p = await open('backup-folder-edited', {
      'status.get': ok({ ...dirtyFolder, backupFolder: { ...dirtyFolder.backupFolder!, state } })
    })
    expect(p.find({ text: dirtyFolder.backupFolder!.path }) && p.find({ text: dirtyFolder.backupFolder!.detail }) &&
      p.find({ label: 'Your edits are left untouched' }) && p.find({ text: /git commit and then git push/ }), 'missing warning')
    expect(!p.find(button('Update backup folder')) && !p.find(button('Set up backup folder')), 'wrong folder action')
    await p.select(tabs, 'sync')
    expect(p.find(attention) && p.find(save)?.disabled === false, 'wrong actions')
    clean(p)
  }
})

test('a missing or outdated backup folder can be updated in one click, other states cannot', async () => {
  const expected: Record<BackupFolderState, [label: string, action: string | null]> = {
    not_created: ['Not cloned yet', 'Set up backup folder'], behind: ['Update available', 'Update backup folder'],
    up_to_date: ['Synced', null], dirty: ['Has local edits', null],
    diverged: ['Differs from online copy', null], conflict: ['Folder conflict', null]
  }
  for (const state of Object.keys(expected) as BackupFolderState[]) {
    const [label, action] = expected[state]
    let kind = ''
    const p = await open('ready', {
      'status.get': ok({ ...ready, backupFolder: { ...dirtyFolder.backupFolder!, state } }),
      'job.run': request => {
        kind = request.kind
        return ok({ ...running, kind: request.kind })
      }
    })
    await p.select(tabs, 'settings')
    expect(p.find({ type: 'Badge', text: label }), 'missing ' + label)
    expect(!!p.find(button('Set up backup folder')) === (action === 'Set up backup folder') &&
      !!p.find(button('Update backup folder')) === (action === 'Update backup folder'), 'wrong action for ' + state)
    if (action) {
      expect(p.find({ text: /never overwrites your edits/ }) && p.find({ text: dirtyFolder.backupFolder!.path }), 'unclear folder action')
      await p.press(button(action))
      expect(kind === 'connect' && p.find({ label: 'Connection in progress' }) && p.find(button(action))?.disabled, 'update not started')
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
  const p = await open('share-bot', {
    'status.get': ok({ ...sharer, settingsIssues: [{ path: '$.backupParentDir', message: 'Choose a full path.' }] }),
    'repo.checkVisibility': () => { throw new Error('nothing to check') },
    'job.runForBot': ({ request, workspaceId, orcaBotId }) => {
      expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong share target')
      requests.push(request)
      return ok({ ...running, kind: request.kind })
    }
  })
  const publish = button('Share Fern')
  expect(p.find(publish)?.disabled === false && !p.find(save), 'single workspace not selected')
  expect(p.find({ text: /Anyone who can see this project can read.*Memory is never shared/ }), 'missing privacy note')
  await choose(p)
  expect(p.valueOf({ label: 'Short name' }) === 'fern' && p.valueOf({ label: 'Project branch' }) === 'main', 'not filled in')
  await p.type({ label: 'Short name' }, 'Fern Bot', { replace: true })
  expect(p.find(publish)?.disabled && p.find({ text: /lowercase letters/ }), 'bad short name allowed')
  await p.type({ label: 'Short name' }, 'fern', { replace: true })
  await p.press(publish)
  expect(JSON.stringify(requests) === JSON.stringify([{ kind: 'publish-blueprint', projectRepoUrl: blueprint.repoUrl,
    baseRef: 'main', botSlug: 'fern', bot: { orcaBotId: 'b1', manifest: { schemaVersion: 1, slug: 'fern', name: 'Fern',
      agent: 'claude', model: null, effort: null, codeWork: null, questions: null, tools: [], purpose: null },
      replaceSettings: false } }]), JSON.stringify(requests))
  expect(p.find({ label: 'Bot blueprint publish in progress' }) && p.find(publish)?.disabled, 'second publish allowed while running')
  const prUrl = 'https://git.example.com/team/moon-garden/pull/7'
  await p.post('job.changed', { ...running, kind: 'publish-blueprint', status: 'succeeded', finishedAt: Date.now(),
    publications: [{ botSlug: 'fern', branch: 'menagerie/fern-abcdef', commit: 'f'.repeat(40), prUrl }] })
  expect(p.find({ type: 'Link' })?.props.href === prUrl, 'missing pull request')
  clean(p)
})

test('publishing ignores private repository privacy and keeps the form afterwards', async () => {
  const requests: PlanRequest[] = []
  const p = await open('share-bot-connected', {
    'status.get': ok({ ...ready, localBots: sharer.localBots,
      localProjects: [{ ...sharer.localProjects![0], baseRef: null }] }),
    'repo.checkVisibility': ok({ visibility: 'public', detail: null, checkedAt: 1 }),
    'job.runForBot': ({ request, workspaceId, orcaBotId }) => {
      expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong share target')
      requests.push(request)
      return ok(succeeded({}, { kind: request.kind }))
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
  expect(p.valueOf({ label: 'Project branch' }) === 'develop', 'form lost')
  clean(p)
})

test('shared settings are only replaced when the user asks, whatever the local checkout shows', async () => {
  const requests: PlanRequest[] = []
  const p = await open('share-bot', {
    'job.runForBot': ({ request, workspaceId, orcaBotId }) => {
      expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong share target')
      requests.push(request)
      return ok(succeeded({}, { kind: request.kind, progress: { completed: 1, total: 1,
        message: 'The project already has this version of the bot. There is nothing to publish.' } }))
    }
  })
  const replace = { label: 'Replace saved settings' }
  await choose(p)
  expect(p.find({ text: /settings and tools stay the same/ }), 'kept settings not explained')
  await p.press(button('Share Fern'))
  expect(p.find({ text: /nothing to publish/ }) && !p.find({ type: 'Link' }), 'empty publish not explained')
  await p.toggle(replace)
  expect(!p.find({ text: /settings and tools stay the same/ }) && p.find({ text: /tools are reset/ }), 'wrong promise')
  await p.press(button('Share Fern'))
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
      'job.runForBot': ({ workspaceId, orcaBotId, request }) => {
        expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong save target')
        requests.push(request)
        return ok({ ...running, kind: request.kind })
      }
    })
    expect(!p.find(restoreBot) && p.find({ text: /Orca defaults/ }), 'first save state')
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
  const message = 'Selected bot changed. Open the bot in Orca and try again.'
  let calls = 0
  const p = await open('restore-ready', {
    'bot.current': input => ok(input.workspaceId === 'B' ? otto : fern),
    'status.get': ok({ ...ready, bots: [
      { ...ready.bots[0], slug: 'original' },
      { ...ready.bots[0], name: 'Otto', orcaId: 'b2', slug: 'otto' }
    ] }),
    'job.runForBot': ({ workspaceId, orcaBotId, request }) => {
      if (++calls > 1) return ok({ ...running, kind: request.kind })
      expect(workspaceId === 'A' && orcaBotId === 'b1' && request.kind === 'restore' &&
        !request.projectSlugs.length && request.botSlugs.join() === 'original' && !request.cloneRoot, 'wrong restore')
      return { ok: false, error: { code: 'conflict', message, retryable: true } }
    }
  })
  await p.press(restoreBot)
  expect(p.find({ text: message }) && !p.find({ type: 'Progress' }), 'lost focus message')
  await workspace(p, 'B')
  expect(p.find(button('Restore Otto')) && p.find({ text: message }), 'trailing event erased the focus message')
  await workspace(p, 'A')
  expect(p.find(restoreBot) && !p.find({ text: message }), 'focus message survived a second switch')
  calls = 0
  await p.press(restoreBot)
  await workspace(p, 'B')
  expect(p.find({ text: message }), 'trailing event erased the second message')
  await p.press(button('Restore Otto'))
  expect(calls === 2 && !p.find({ text: message }), 'focus message survived the next action')
  clean(p)
})

const otto = { ...fern, workspaceId: 'B', bot: { ...fern.bot, orcaBotId: 'b2', name: 'Otto', suggestedSlug: 'otto' } }
function workspace(p: TestPanel, workspaceId: string) {
  return p.emit('workspace.changed', { context: { workspaceId, branch: 'main', displayName: 'Bot', terminals: [{ id: 't' }] } })
}

test('terminal changes keep the sharing form, switching bots clears it', async () => {
  let reads = 0
  const p = await open('share-bot', {
    'bot.current': input => {
      reads++
      return ok(input.workspaceId === 'B' ? otto : fern)
    }
  })
  await p.toggle(options)
  await p.type({ label: 'Purpose (optional)' }, 'Tend plants')
  await p.toggle({ label: 'Replace saved settings' })
  await workspace(p, 'A')
  expect(reads === 1 && p.valueOf({ label: 'Purpose (optional)' }) === 'Tend plants' &&
    p.valueOf({ label: 'Replace saved settings' }), 'terminal churn reset the form')
  await workspace(p, 'B')
  expect(!p.find(button('Share Fern')) && p.find(button('Share Otto')), 'wrong bot after switch')
  if (!p.find({ label: 'Purpose (optional)' })) await p.toggle(options)
  expect(p.valueOf({ label: 'Purpose (optional)' }) === '' && !p.valueOf({ label: 'Replace saved settings' }),
    'choices crossed workspaces')
  await p.setVisible(false)
  await p.setVisible(true)
  expect(reads === 3, 'missing visibility recheck')
  clean(p)
})

test('a late job reply still shows the running job, and late bot lookups cannot replace the new workspace', async () => {
  let resolveJob!: () => void
  let resolveBot!: () => void
  let jobRequested!: () => void
  let lookupStarted!: () => void
  const requested = new Promise<void>(resolve => { jobRequested = resolve })
  const looking = new Promise<void>(resolve => { lookupStarted = resolve })
  const p = await open('ready', {
    'job.runForBot': async () => {
      jobRequested()
      await new Promise<void>(resolve => { resolveJob = resolve })
      return ok({ ...running, kind: 'save' as const })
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
  await requested
  const switched = workspace(p, 'B')
  resolveJob()
  await Promise.all([switched, pending])
  expect(p.find(button('Save Otto'))?.disabled && p.find({ label: 'Save in progress' }) && p.find(button('Cancel')),
    'running job hidden after a switch')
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

test('a focus error that arrives after the switch is shown until the next one', async () => {
  const message = 'Selected bot changed. Open the bot in Orca and try again.'
  let p!: TestPanel
  let switched = Promise.resolve()
  p = await open('ready', {
    'bot.current': ({ workspaceId }) => ok(workspaceId === 'B' ? otto : fern),
    'job.runForBot': async () => {
      switched = workspace(p, 'B')
      await new Promise<void>(resolve => setImmediate(resolve))
      return { ok: false, error: { code: 'conflict', message, retryable: true } }
    }
  })
  await p.press(save)
  await switched
  expect(p.find(button('Save Otto')) && p.find({ text: message }), 'late error hidden')
  await workspace(p, 'A')
  expect(p.find(save) && !p.find({ text: message }), 'late error survived the next switch')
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
      return scenarios.ready.requests['repo.checkVisibility']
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
  expect(p.find(attention) && p.find(save)?.disabled && !p.find(restoreBot), 'config issue ignored')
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

test('configuration issues allow connecting and folder updates with verified private access', async () => {
  for (const connected of [false, true]) {
    const p = await open('settings', {
      'status.get': ok({ ...ready, repo: connected ? ready.repo : null,
        configIssues: [{ path: 'repo', message: 'Broken config' }],
        backupFolder: { ...dirtyFolder.backupFolder!, state: 'behind' } }),
      'job.run': request => {
        expect(request.kind === 'connect', 'wrong request')
        return ok({ ...running, kind: request.kind })
      }
    })
    const action = button(connected ? 'Update backup folder' : 'Connect')
    expect(p.find({ text: 'Broken config' }) && p.find(action)?.disabled === false, 'connection blocked')
    await p.press(action)
    expect(p.find({ label: 'Connection in progress' }), 'connection not started')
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

test('saving settings auto-connects when repo is missing or backup folder is not_created or behind, never on passive events', async () => {
  for (const state of [null, 'not_created', 'behind'] as const) {
    const requests: PlanRequest[] = []
    let savedSettings = ready.settings
    const snapshot = () => ({
      ...ready,
      settings: savedSettings,
      repo: state === null ? null : ready.repo,
      backupFolder: state === null ? null : { ...dirtyFolder.backupFolder!, state }
    })
    const p = await open('settings', {
      'status.get': () => ok(snapshot()),
      'settings.save': input => {
        savedSettings = input
        return ok(input)
      },
      'job.run': request => {
        requests.push(request)
        return ok({ ...running, kind: request.kind })
      }
    })
    await p.post('status.changed', snapshot())
    await workspace(p, 'B')
    await p.select(tabs, 'sync')
    await p.press(button('Refresh'))
    expect(!requests.length, 'passive refresh or events started connect for ' + String(state))
    await p.select(tabs, 'settings')
    await p.press(button('Save settings'))
    expect(requests.length === 1 && requests[0].kind === 'connect', 'expected auto-connect for ' + String(state))
    expect(p.find({ text: 'Settings saved.' }) && p.find({ label: 'Connection in progress' }), 'missing saved notice or running job')
    clean(p)
  }
})

test('saving settings does not auto-connect when empty, invalid, non-private, folder settled, or job running', async () => {
  const cases: {
    name: string
    url?: string
    visibility?: 'auth_required' | 'public' | 'unknown'
    snapshot: (settings: MenagerieSettings) => typeof ready
  }[] = [
    { name: 'empty URL', url: ' ', snapshot: settings => ({ ...contributor, settings }) },
    { name: 'settingsIssues', snapshot: settings => ({ ...ready, settings, repo: null,
      settingsIssues: [{ path: '$.backupParentDir', message: 'Choose a full path.' }] }) },
    { name: 'public repo', visibility: 'public', snapshot: settings => ({ ...ready, settings, repo: null }) },
    { name: 'unknown visibility', visibility: 'unknown', snapshot: settings => ({ ...ready, settings, repo: null }) },
    { name: 'connected without backup folder', snapshot: settings => ({ ...ready, settings, backupFolder: null }) },
    ...(['up_to_date', 'dirty', 'diverged', 'conflict'] as const).map(state => ({
      name: 'folder ' + state,
      snapshot: (settings: MenagerieSettings) => ({ ...ready, settings, backupFolder: { ...dirtyFolder.backupFolder!, state } })
    })),
    { name: 'running job on refresh', snapshot: settings => ({ ...ready, settings, repo: null, job: running }) }
  ]
  for (const item of cases) {
    let calls = 0
    let current = ready.settings
    const p = await open('settings', {
      'status.get': () => ok(item.snapshot(current)),
      'settings.save': input => {
        current = input
        return ok(input)
      },
      'repo.checkVisibility': ok({ visibility: item.visibility ?? 'auth_required', detail: null, checkedAt: 1 }),
      'job.run': request => {
        calls++
        return ok({ ...running, kind: request.kind })
      }
    })
    if (item.url !== undefined) await p.type(repoField, item.url, { replace: true })
    // Clear running job before clicking Save settings for the running-job-on-refresh case so Save settings is enabled.
    if (item.name === 'running job on refresh') await p.post('job.changed', succeeded())
    await p.press(button('Save settings'))
    expect(calls === 0, 'unexpected auto-connect for ' + item.name)
    expect(p.find({ text: 'Settings saved.' }), 'missing saved notice for ' + item.name)
    if (item.name === 'running job on refresh') {
      await p.post('job.changed', succeeded())
      await p.press(button('Connect'))
      expect(calls === 1, 'manual Connect fallback unavailable after busy save')
    }
    clean(p)
  }
})

test('Sync Overwrite backup copy is one-shot, warns, resets on save, project switch, and bot switch, and hides for workspace projects', async () => {
  const requests: PlanRequest[] = []
  const p = await open('share-bot-connected', {
    'bot.current': input => ok(input.workspaceId === 'B' ? otto : fern),
    'job.runForBot': ({ request }) => {
      requests.push(request)
      return ok(succeeded({ subject: 'Fern' }, { kind: request.kind }))
    }
  })
  const overwriteSwitch = { label: 'Overwrite backup copy' }
  const overwriteButton = button('Overwrite Fern in backup')
  expect(p.find(save) && !p.find(overwriteButton) && !p.find(overwriteSwitch), 'overwrite visible before expanding Options')
  await p.toggle(options)
  expect(!p.valueOf(overwriteSwitch) && p.find(save) && !p.find({ text: /Other bots in the backup are untouched/ }),
    'overwrite not off by default')
  await p.toggle(overwriteSwitch)
  expect(p.find(overwriteButton) && !p.find(restoreBot) &&
    p.find({ text: /Replaces this bot's instructions, skills, and memory in your private backup with this computer's copy\. Other bots in the backup are untouched\./ }),
    'overwrite warning or button label missing')
  await p.press(overwriteButton)
  expect(requests.length === 1 && requests[0].kind === 'save' && requests[0].bots[0].manifest === null &&
    requests[0].bots[0].overwrite === true, 'wrong overwrite request for saved bot')
  expect(!p.valueOf(overwriteSwitch) && p.find(save) && !p.find(overwriteButton), 'overwrite did not reset after save')

  await p.toggle(overwriteSwitch)
  expect(p.find(overwriteButton), 'overwrite did not turn back on')
  await p.select({ label: 'Project' }, 'p2')
  expect(!p.find(overwriteSwitch) && p.find(button('Share Fern')), 'overwrite shown for workspace project')
  await p.toggle(options)
  expect(!p.find(overwriteSwitch), 'overwrite shown inside workspace Options')
  await p.select({ label: 'Project' }, ':private')
  expect(p.find(save) && !p.find(overwriteButton), 'overwrite survived project switch')

  if (!p.find(overwriteSwitch)) await p.toggle(options)
  await p.toggle(overwriteSwitch)
  expect(p.find(overwriteButton), 'overwrite did not turn on before bot switch')
  await workspace(p, 'B')
  expect(p.find(button('Save Otto')) && !p.find(button('Overwrite Otto in backup')), 'overwrite survived bot switch')
  clean(p)

  // First save / owner takeover sends fresh local manifest with overwrite: true.
  const firstRequests: PlanRequest[] = []
  const q = await open('first-save', {
    'job.runForBot': ({ request }) => {
      firstRequests.push(request)
      return ok(succeeded({ subject: 'Fern' }, { kind: request.kind }))
    }
  })
  await q.toggle(options)
  await q.toggle(overwriteSwitch)
  await q.press(overwriteButton)
  expect(firstRequests.length === 1 && firstRequests[0].kind === 'save' &&
    firstRequests[0].bots[0].overwrite === true &&
    firstRequests[0].bots[0].manifest?.slug === 'fern' &&
    firstRequests[0].bots[0].manifest?.agent === 'claude' &&
    firstRequests[0].bots[0].manifest?.purpose === null, 'wrong overwrite request for unmatched bot')
  clean(q)
})

test('Advanced save per-bot Overwrite backup copy sends overwrite for private bots, resets after submit, and clears on publish', async () => {
  const requests: PlanRequest[] = []
  const p = await open('settings', {
    'job.run': request => {
      requests.push(request)
      return ok(succeeded({}, { kind: request.kind }))
    }
  })
  const overwriteSwitch = { label: 'Overwrite backup copy' }
  await p.toggle(advanced)
  await p.toggle({ label: /Bot · Fern/ })
  expect(p.find(overwriteSwitch) && !p.valueOf(overwriteSwitch) &&
    !p.find({ text: /Other bots in the backup are untouched/ }), 'overwrite not off by default in Advanced save')
  await p.toggle(overwriteSwitch)
  expect(p.find({ text: /Replaces this bot's instructions, skills, and memory in your private backup with this computer's copy\. Other bots in the backup are untouched\./ }),
    'missing overwrite warning in Advanced save')
  await p.toggle({ label: /Publish a bot blueprint/ })
  expect(!p.find(overwriteSwitch), 'overwrite shown while publishing')
  await p.toggle({ label: /Publish a bot blueprint/ })
  expect(!p.valueOf(overwriteSwitch), 'overwrite not cleared when switching to publish')
  await p.toggle(overwriteSwitch)
  await p.press(saveSelected)
  expect(requests.length === 1 && requests[0].kind === 'save' &&
    requests[0].bots[0].source.kind === 'private' && requests[0].bots[0].overwrite === true,
    'overwrite not sent in Advanced save')
  expect(!p.valueOf(overwriteSwitch), 'overwrite did not reset after Advanced save submit')
  await p.press(saveSelected)
  expect(requests.length === 2 && requests[1].kind === 'save' &&
    requests[1].bots[0].overwrite === undefined, 'overwrite not omitted on subsequent save')
  clean(p)
})

test('saving settings vetoes auto-connect for dirty, diverged, or conflict backup folders even when repo is not connected', async () => {
  for (const state of ['dirty', 'diverged', 'conflict'] as const) {
    let calls = 0
    let current = ready.settings
    const p = await open('settings', {
      'status.get': () => ok({
        ...ready,
        settings: current,
        repo: null,
        backupFolder: { ...dirtyFolder.backupFolder!, state }
      }),
      'settings.save': input => {
        current = input
        return ok(input)
      },
      'job.run': request => {
        calls++
        return ok({ ...running, kind: request.kind })
      }
    })
    await p.press(button('Save settings'))
    expect(calls === 0, 'unexpected auto-connect for !repo + ' + state)
    expect(p.find({ text: 'Settings saved.' }), 'missing saved notice for !repo + ' + state)
    clean(p)
  }
})

test('saving settings skips auto-connect if a live status.changed event supersedes privateRepoUrl or backupParentDir', async () => {
  for (const patch of [
    { privateRepoUrl: 'https://git.example.com/me/other.git' },
    { backupParentDir: '/home/me/OtherBackups' }
  ] as const) {
    let calls = 0
    let checks = 0
    let current: MenagerieSettings = {
      privateRepoUrl: ready.repo!.url,
      backupParentDir: '/home/me/Backups',
      orcaCliPath: null
    }
    let p!: TestPanel
    let pushed = Promise.resolve()
    p = await open('settings', {
      'status.get': () => ok({ ...ready, settings: current, repo: null }),
      'settings.save': input => {
        current = input
        return ok(input)
      },
      'repo.checkVisibility': async () => {
        if (++checks === 2) {
          pushed = p.post('status.changed', { ...ready, settings: { ...current, ...patch }, repo: null })
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        return ok({ visibility: 'auth_required' as const, detail: null, checkedAt: 1 })
      },
      'job.run': request => {
        calls++
        return ok({ ...running, kind: request.kind })
      }
    })
    await p.press(button('Save settings'))
    await pushed
    expect(calls === 0, 'auto-connected after superseded settings: ' + JSON.stringify(patch))
    clean(p)
  }
})

test('overwrite consent clears on Save settings, bot deselection, slug edits, and workspace switch', async () => {
  const overwriteSwitch = { label: 'Overwrite backup copy' }
  let current = ready.settings
  const p = await open('ready', {
    'status.get': () => ok({ ...ready, settings: current }),
    'settings.save': input => {
      current = input
      return ok(input)
    }
  })
  await p.toggle(options)
  await p.toggle(overwriteSwitch)
  expect(p.find(button('Overwrite Fern in backup')), 'Sync overwrite not enabled')
  await p.select(tabs, 'settings')
  await p.type(repoField, 'https://git.example.com/me/private-b.git', { replace: true })
  await p.press(button('Save settings'))
  await p.select(tabs, 'sync')
  expect(p.find(save) && !p.find(button('Overwrite Fern in backup')), 'Sync overwrite survived Save settings')
  clean(p)

  // Advanced save: deselecting bot, editing target slug, and workspace switch all clear overwrite.
  const q = await open('settings', {
    'bot.current': input => ok(input.workspaceId === 'B' ? otto : fern),
    'status.get': ok({ ...ready, bots: [{ ...ready.bots[0], slug: null, state: 'not_saved' }] })
  })
  await q.toggle(advanced)
  const botCheckbox = { label: /Bot · Fern/ }
  await q.toggle(botCheckbox)
  await q.toggle(overwriteSwitch)
  expect(q.valueOf(overwriteSwitch), 'Advanced save overwrite not enabled')
  await q.toggle(botCheckbox)
  await q.toggle(botCheckbox)
  expect(!q.valueOf(overwriteSwitch), 'Advanced save overwrite survived deselecting bot')

  await q.toggle(overwriteSwitch)
  expect(q.valueOf(overwriteSwitch), 'Advanced save overwrite not re-enabled before slug edit')
  await q.type({ label: 'Short name' }, 'fern-two', { replace: true })
  expect(!q.valueOf(overwriteSwitch), 'Advanced save overwrite survived slug edit')

  await q.toggle(overwriteSwitch)
  expect(q.valueOf(overwriteSwitch), 'Advanced save overwrite not re-enabled before workspace switch')
  await workspace(q, 'B')
  expect(!q.valueOf(overwriteSwitch), 'Advanced save overwrite survived workspace switch')
  clean(q)
})

const localSwitch = { label: 'Overwrite local copy' }
const overwriteFern = button('Overwrite Fern on this computer')

async function enableLocalOverwrite(p: TestPanel) {
  if (!p.find(localSwitch)) await p.toggle(options)
  expect(!p.valueOf(localSwitch) && p.find(restoreBot), 'local overwrite not off by default')
  await p.toggle(localSwitch)
  expect(p.find(overwriteFern), 'overwrite action missing')
}

test('Restore consumes local overwrite before dispatch even on failure and retries as a merge', async () => {
  const requests: PlanRequest[] = []
  const p = await open('restore-ready', {
    'job.runForBot': ({ workspaceId, orcaBotId, request }) => {
      expect(workspaceId === 'A' && orcaBotId === 'b1', 'wrong overwrite target')
      requests.push(request)
      if (requests.length === 1) throw new Error('offline')
      return ok(succeeded())
    }
  })
  expect(p.find(options) && !p.find(localSwitch), 'Options already expanded')
  await enableLocalOverwrite(p)
  expect(p.find({ text: "Replaces this computer's instructions, skills, and memory for Fern with the backup copy, including removing local-only skills and memory files. Overwritten files are backed up locally first." }), 'missing local warning')
  await p.press(overwriteFern)
  expect(!p.valueOf(localSwitch) && p.find(restoreBot) && !p.find({ text: /local-only skills/ }), 'overwrite survived failure')
  await p.press(restoreBot)
  await enableLocalOverwrite(p)
  await p.press(overwriteFern)
  expect(!p.valueOf(localSwitch) && p.find(restoreBot), 'overwrite survived success')
  expect(requests.length === 3 && requests.every((request, i) => request.kind === 'restore' &&
    request.botSlugs.join() === 'fern' && !request.projectSlugs.length && request.cloneRoot === null &&
    !!request.overwrite === (i !== 1)), 'wrong one-shot requests')
  clean(p)
})

test('Restore resets overwrite on tab, workspace, slug, snapshot and repo changes independently of Sync', async () => {
  const p = await open('ready', {
    'bot.current': ({ workspaceId }) => ok(workspaceId === 'B' ? otto : fern)
  })
  await p.toggle(options)
  await p.toggle({ label: 'Overwrite backup copy' })
  await p.select(tabs, 'restore')
  await enableLocalOverwrite(p)
  await p.select(tabs, 'sync')
  expect(p.find(button('Overwrite Fern in backup')) && !p.find(localSwitch), 'Sync overwrite changed')
  await p.select(tabs, 'restore')
  await enableLocalOverwrite(p)
  await workspace(p, 'B')
  expect(p.find({ text: 'No backup found for Otto.' }), 'stale bot')
  await workspace(p, 'A')
  const renamed = { ...ready, bots: [{ ...ready.bots[0], slug: 'new-name' }] }
  const url = 'https://git.example.com/me/other.git'
  for (const snapshot of [renamed, { ...renamed, lastSyncedAt: 1 },
    { ...renamed, settings: { ...ready.settings, privateRepoUrl: url }, repo: { ...ready.repo!, url } }]) {
    await enableLocalOverwrite(p)
    await p.post('status.changed', snapshot)
    expect(p.find(restoreBot) && !p.find(overwriteFern), 'overwrite survived status change')
  }
  clean(p)
})

test('Restore uses unique saved names, rejects ambiguous bindings and ignores suggested slugs', async () => {
  const saved = { ...restore.bots[0], name: 'FERN', slug: 'garden' }
  const requests: PlanRequest[] = []
  const p = await open('restore-ready', {
    'status.get': ok({ ...ready, bots: [saved] }),
    'job.runForBot': ({ request }) => {
      requests.push(request)
      return ok(succeeded())
    }
  })
  await p.press(restoreBot)
  expect(requests.length === 1 && requests[0].kind === 'restore' && requests[0].botSlugs.join() === 'garden' &&
    !requests[0].overwrite, 'unique name did not resolve to the saved slug')
  const ambiguous = 'More than one saved backup matches Fern.'
  const missing = 'No backup found for Fern.'
  for (const { bots, message } of [
    { bots: [saved, { ...saved, name: 'Fern', slug: 'other' }], message: ambiguous },
    { bots: [ready.bots[0], { ...ready.bots[0], slug: 'other' }], message: ambiguous },
    { bots: [{ ...saved, name: 'Otto', slug: 'fern' }, { ...ready.bots[0], slug: null }], message: missing },
    { bots: [{ ...saved, orcaId: 'another-live-bot' }], message: missing }
  ]) {
    await p.post('status.changed', { ...ready, bots })
    expect(!p.find(restoreBot) && p.find({ text: message }), 'expected ' + message + ' in ' + JSON.stringify(p.tree()))
    await p.select(tabs, 'sync')
    expect(!p.find(restoreBot), 'restore button shown on Sync')
    await p.select(tabs, 'restore')
  }
  clean(p)
})

test('Restore lists saved names as paged text without a match or bot, and retries unavailable focus', async () => {
  for (const scenario of ['restore-no-match', 'restore-not-bot'] as const) {
    const bots = Array.from({ length: 7 }, (_, i) => ({ ...ready.bots[0], name: 'Bot ' + i, slug: 'bot-' + i, orcaId: null }))
    const p = await open(scenario, { 'status.get': ok({ ...ready, bots }) })
    expect(p.find({ text: scenario === 'restore-no-match' ? 'No backup found for Otto.' : 'Open a bot in Orca to restore it.' }) &&
      p.find({ type: 'Text', text: 'Bot 0' }) && !p.find({ text: 'Bot 6' }) && !p.find(restoreBot) &&
      !p.find({ type: 'Checkbox', label: /Bot / }), 'wrong saved list')
    await p.press(button('Next'))
    expect(p.find({ text: 'Bot 6' }), 'missing next page')
    clean(p)
  }
  let retry = false
  const p = await open('restore-unavailable', {
    'bot.current': () => retry ? ok(fern) : scenarios['restore-unavailable'].requests['bot.current']
  })
  expect(p.find({ text: 'Menagerie could not tell which bot is open.' }) && !p.find(restoreBot), 'focus error missing')
  retry = true
  await p.press(button('Try again'))
  expect(p.find(restoreBot), 'retry failed')
  clean(p)
})

test('Restore hides the old bot and disables actions during a workspace lookup', async () => {
  let resume!: () => void
  let started!: () => void
  const checking = new Promise<void>(resolve => { started = resolve })
  const p = await open('restore-ready', {
    'status.get': ok({ ...ready, projectBlueprints: [blueprint] }),
    'bot.current': async ({ workspaceId }) => {
      if (workspaceId !== 'B') return ok(fern)
      started()
      await new Promise<void>(resolve => { resume = resolve })
      return ok(otto)
    }
  })
  await p.toggle(projects)
  await p.toggle(blueprints)
  const pending = workspace(p, 'B')
  await checking
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(p.find({ text: 'Checking bot…' }) && !p.find(restoreBot) && p.find(restoreProjects)?.disabled &&
    p.find(importOtto)?.disabled, 'stale actions while switching')
  resume()
  await pending
  expect(p.find({ text: 'No backup found for Otto.' }), 'new focus not shown')
  clean(p)
})

test('Restore refreshes stale bindings for a recreated bot and targets its new ID', async () => {
  const recreated = { ...fern, workspaceId: 'B', bot: { ...fern.bot, orcaBotId: 'new-fern' } }
  let reads = 0
  let target = ''
  const p = await open('restore-ready', {
    'bot.current': ({ workspaceId }) => ok(workspaceId === 'B' ? recreated : fern),
    'status.get': () => ++reads === 1 ? ok({ ...ready, localBots: [fern.bot] })
      : ok({ ...ready, localBots: [recreated.bot], bots: [{ ...ready.bots[0], orcaId: null }] }),
    'job.runForBot': ({ workspaceId, orcaBotId, request }) => {
      if (request.kind === 'restore') target = [workspaceId, orcaBotId, ...request.botSlugs].join('/')
      return ok(running)
    }
  })
  await workspace(p, 'B')
  expect(reads === 2 && p.find(restoreBot), 'stale binding blocked the recreated bot')
  await p.setVisible(false)
  await p.setVisible(true)
  expect(reads === 2, 'known bot triggered another status refresh')
  await p.press(restoreBot)
  expect(target === 'B/new-fern/fern', 'restore targeted the deleted bot')
  clean(p)
})

test('Restore Refresh rechecks both focus and backup without leaving the tab', async () => {
  let reads = 0
  let checks = 0
  const p = await open('restore-ready', {
    'bot.current': () => { checks++; return ok(fern) },
    'status.get': () => ++reads === 1 ? ok({ ...ready, bots: [] }) : ok(ready)
  })
  expect(p.find({ text: 'No backup found for Fern.' }), 'unexpected initial match')
  await p.press(button('Refresh'))
  expect(reads === 2 && checks === 2 && p.valueOf(tabs) === 'restore' && p.find(restoreBot), 'refresh failed')
  clean(p)
})

type TreeNode = { type?: string; text?: string; props?: Record<string, unknown>; children?: unknown[] }

function nodeText(node: unknown): string {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  const n = node as TreeNode
  if (typeof n.text === 'string') return n.text
  if (typeof n.props?.text === 'string') return n.props.text
  if (Array.isArray(n.children)) return n.children.map(nodeText).join('')
  return ''
}

function findRows(node: unknown, out: TreeNode[] = []): TreeNode[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findRows(item, out)
    return out
  }
  const n = node as TreeNode
  if (n.type === 'Row') out.push(n)
  if (Array.isArray(n.children)) findRows(n.children, out)
  return out
}

function hasInlineBotRow(p: TestPanel, name: string) {
  return findRows(p.tree()).some(row => {
    const children = (row.children ?? []) as TreeNode[]
    return children.some(child => child.type === 'Text' && nodeText(child) === 'Bot') &&
      children.some(child => child.type === 'Heading' && nodeText(child) === name)
  })
}

test('Sync has no Restore button and both Sync and Restore render Bot label and name on one Row', async () => {
  const p = await open('share-bot-connected')
  expect(p.find(save) && !p.find(restoreBot), 'Sync should show Save without Restore')
  expect(hasInlineBotRow(p, 'Fern'), 'Sync Bot label and name not in the same Row')
  await p.toggle(options)
  await p.toggle({ label: 'Overwrite backup copy' })
  expect(p.find(button('Overwrite Fern in backup')) && !p.find(restoreBot), 'Sync Overwrite should not show Restore')
  await p.select({ label: 'Project' }, 'p2')
  expect(p.find(button('Share Fern')) && !p.find(restoreBot), 'Sync Share should not show Restore')
  await p.select(tabs, 'restore')
  expect(p.find(restoreBot) && hasInlineBotRow(p, 'Fern'), 'Restore Bot label and name not in the same Row')
  clean(p)
})

test('job cards appear only on the tab that started the job and fall back by kind on reload', async () => {
  let seq = 0
  const p = await open('settings', {
    'status.get': ok({ ...ready, repo: null }),
    'job.run': request => ok({ ...running, id: 'job-' + ++seq, kind: request.kind }),
    'job.runForBot': ({ request }) => ok({ ...running, id: 'job-' + ++seq, kind: request.kind })
  })
  // Settings: Connect
  await p.press(button('Connect'))
  expect(p.find({ label: 'Connection in progress' }), 'Connect job missing on Settings')
  await p.select(tabs, 'sync')
  expect(!p.find({ label: 'Connection in progress' }), 'Connect job leaked onto Sync')
  await p.select(tabs, 'restore')
  expect(!p.find({ label: 'Connection in progress' }), 'Connect job leaked onto Restore')
  await p.select(tabs, 'settings')
  expect(p.find({ label: 'Connection in progress' }), 'Connect job lost on Settings')
  await p.post('job.changed', succeeded({}, { id: 'job-' + seq, kind: 'connect' }))
  await p.post('status.changed', { ...ready, job: null })

  // Settings: Advanced save (kind: 'save', but started from Settings)
  await p.toggle(advanced)
  await p.toggle({ label: /Bot · Fern/ })
  await p.press(saveSelected)
  expect(p.find({ label: 'Save in progress' }), 'Advanced save job missing on Settings')
  await p.select(tabs, 'sync')
  expect(!p.find({ label: 'Save in progress' }), 'Advanced save job leaked onto Sync')
  await p.select(tabs, 'restore')
  expect(!p.find({ label: 'Save in progress' }), 'Advanced save job leaked onto Restore')
  await p.select(tabs, 'settings')
  expect(p.find({ label: 'Save in progress' }), 'Advanced save job lost on Settings')
  await p.post('job.changed', succeeded({}, { id: 'job-' + seq, kind: 'save' }))

  // Sync: Save
  await p.select(tabs, 'sync')
  await p.press(save)
  expect(p.find({ label: 'Save in progress' }), 'Sync save job missing on Sync')
  await p.select(tabs, 'restore')
  expect(!p.find({ label: 'Save in progress' }), 'Sync save job leaked onto Restore')
  await p.select(tabs, 'settings')
  expect(!p.find({ label: 'Save in progress' }), 'Sync save job leaked onto Settings')
  await p.select(tabs, 'sync')
  expect(p.find({ label: 'Save in progress' }), 'Sync save job lost on Sync')
  await p.post('job.changed', succeeded({}, { id: 'job-' + seq, kind: 'save' }))

  // Restore: Restore bot
  await p.select(tabs, 'restore')
  await p.press(restoreBot)
  expect(p.find({ label: 'Restore in progress' }), 'Restore job missing on Restore')
  await p.select(tabs, 'sync')
  expect(!p.find({ label: 'Restore in progress' }), 'Restore job leaked onto Sync')
  await p.select(tabs, 'settings')
  expect(!p.find({ label: 'Restore in progress' }), 'Restore job leaked onto Settings')
  await p.select(tabs, 'restore')
  expect(p.find({ label: 'Restore in progress' }), 'Restore job lost on Restore')
  clean(p)

  // Persisted job fallback by kind on startup
  const cases = [
    { kind: 'connect' as const, owner: 'settings' as const, label: 'Connection complete' },
    { kind: 'restore' as const, owner: 'restore' as const, label: 'Restore complete' },
    { kind: 'import-blueprint' as const, owner: 'restore' as const, label: 'Bot blueprint import complete' },
    { kind: 'save' as const, owner: 'sync' as const, label: 'Save complete' },
    { kind: 'publish-blueprint' as const, owner: 'sync' as const, label: 'Bot blueprint publish complete' }
  ]
  for (const item of cases) {
    const q = await open('ready', {
      'status.get': ok({ ...ready, job: succeeded({}, { id: 'persisted-' + item.kind, kind: item.kind }) })
    })
    for (const tab of ['sync', 'restore', 'settings'] as const) {
      await q.select(tabs, tab)
      expect(Boolean(q.find({ label: item.label })) === (tab === item.owner),
        item.kind + ' visibility wrong on ' + tab)
    }
    clean(q)
  }
})

test('errors stay scoped to their originating tab across navigation while preserving stale-focus handling', async () => {
  const settingsError = 'Settings save failed.'
  const syncError = 'Selected bot changed. Open the bot in Orca and try again.'
  const p = await open('settings', {
    'bot.current': input => ok(input.workspaceId === 'B' ? otto : fern),
    'settings.save': { ok: false, error: { code: 'invalid_input', message: settingsError, retryable: false } },
    'job.runForBot': { ok: false, error: { code: 'conflict', message: syncError, retryable: true } }
  })
  await p.press(button('Save settings'))
  expect(p.find({ text: settingsError }), 'Settings error missing on Settings')

  await p.select(tabs, 'sync')
  expect(!p.find({ text: settingsError }), 'Settings error leaked onto Sync')
  await p.press(save)
  expect(p.find({ text: syncError }), 'Sync error missing on Sync')

  await p.select(tabs, 'restore')
  expect(!p.find({ text: settingsError }) && !p.find({ text: syncError }), 'errors leaked onto Restore')

  await p.select(tabs, 'settings')
  expect(p.find({ text: settingsError }) && !p.find({ text: syncError }), 'Settings error lost or Sync error leaked')

  // Switching workspaces unwraps the Sync stale-focus error without wiping Settings' error.
  await workspace(p, 'B')
  expect(p.find({ text: settingsError }), 'workspace.changed wiped Settings error')
  await p.select(tabs, 'sync')
  expect(p.find({ text: syncError }), 'stale-focus Sync error erased on first workspace.changed')
  await workspace(p, 'A')
  expect(!p.find({ text: syncError }), 'Sync error survived second workspace.changed')
  await p.select(tabs, 'settings')
  expect(p.find({ text: settingsError }), 'Settings error lost after workspace switches')
  clean(p)
})
