import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MenagerieError,
  SCHEMA_VERSION,
  canonicalJson,
  digestOf,
  parseBotManifest,
  parseWorkspacePublication,
  planDigest,
  publicationBranch
} from './model.ts'
import type {
  BotBlueprint,
  BotManifest,
  BotManifestDraft,
  LocalState,
  MenagerieSettings,
  PrivateConfig,
  ProjectSpec
} from './model.ts'
import type { ConfigRepoStatus, LocalBotFiles, OrcaBot, OrcaRepo } from './ports.ts'
import { botFilesDigest, createPlan } from './plan.ts'
import type { PlanInput } from './plan.ts'

const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)
const COMMIT_WS = 'c'.repeat(40)

function fernManifest(overrides: Partial<BotManifest> = {}): BotManifest {
  return {
    schemaVersion: SCHEMA_VERSION,
    slug: 'fern',
    name: 'Fern',
    purpose: 'Waters the imaginary plants.',
    agent: 'claude',
    model: 'example-model-1',
    effort: 'high',
    codeWork: 'workers',
    questions: 'needs-you',
    tools: [
      { kind: 'url', name: 'almanac', url: 'https://mcp.example.com/almanac' },
      { kind: 'command', name: 'watering-can', command: 'npx -y @example/watering-can' }
    ],
    ...overrides
  }
}

function ottoManifest(overrides: Partial<BotManifest> = {}): BotManifest {
  return {
    schemaVersion: SCHEMA_VERSION,
    slug: 'otto',
    name: 'Otto',
    purpose: 'Reviews changes to the fictional teapot.',
    agent: 'codex',
    model: null,
    effort: null,
    codeWork: null,
    questions: null,
    tools: [],
    ...overrides
  }
}

function fernBlueprint(soul = 'Waters the imaginary plants.\n'): BotBlueprint {
  return {
    manifest: fernManifest(),
    soul,
    skills: [
      {
        path: 'skills/watering/SKILL.md',
        encoding: 'utf8',
        content: 'Water the driest plant first.\n',
        executable: false
      }
    ]
  }
}

function ottoBlueprint(soul = 'Reviews changes to the fictional teapot.\n'): BotBlueprint {
  return {
    manifest: ottoManifest(),
    soul,
    skills: [
      {
        path: 'skills/review/SKILL.md',
        encoding: 'utf8',
        content: 'Check that the lid still fits.\n',
        executable: false
      }
    ]
  }
}

function teapotProject(overrides: Partial<ProjectSpec> = {}): ProjectSpec {
  return {
    schemaVersion: SCHEMA_VERSION,
    slug: 'teapot',
    name: 'Teapot',
    repoUrl: 'https://github.com/acme/teapot.git',
    baseRef: 'main',
    directory: 'teapot',
    ...overrides
  }
}

function samplePrivateConfig(overrides: Partial<PrivateConfig> = {}): PrivateConfig {
  return {
    manifest: { schemaVersion: SCHEMA_VERSION, kind: 'menagerie' },
    projects: [teapotProject()],
    bots: [
      {
        binding: { schemaVersion: SCHEMA_VERSION, slug: 'fern', source: { kind: 'private' } },
        blueprint: fernBlueprint(),
        memory: {
          index: '- [Cactus](memory/cactus.md): needs little water\n',
          files: [
            {
              path: 'memory/cactus.md',
              encoding: 'utf8',
              content: 'The imaginary cactus is watered once a month.\n',
              executable: false
            }
          ]
        }
      },
      {
        binding: {
          schemaVersion: SCHEMA_VERSION,
          slug: 'otto',
          source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/otto' }
        },
        blueprint: null,
        memory: { index: null, files: [] }
      }
    ],
    ...overrides
  }
}

function baseInput(overrides: Partial<PlanInput> = {}): PlanInput {
  const settings: MenagerieSettings = {
    privateRepoUrl: 'https://github.com/acme/menagerie-private.git',
    backupParentDir: null,
    orcaCliPath: null
  }
  const repoStatus: ConfigRepoStatus = {
    path: '/home/alice/.menagerie/config',
    headCommit: COMMIT_A,
    ahead: 0,
    behind: 0,
    dirty: false
  }
  return {
    request: { kind: 'connect' },
    settings,
    platform: 'linux',
    homeDir: '/home/alice',
    repoStatus,
    remoteConfig: samplePrivateConfig(),
    localState: null,
    orcaRepos: [],
    orcaBots: [],
    localBotFiles: {},
    localBotTools: {},
    existingFolders: {},
    workspaceSources: {},
    baseBotFiles: {},
    ...overrides
  }
}

test('connect plan creates connect-repo action when disconnected and is idempotent once connected', async () => {
  const fresh = await createPlan(baseInput({ request: { kind: 'connect' }, repoStatus: null }))
  assert.equal(fresh.plan.conflicts.length, 0)
  assert.equal(fresh.plan.actions.length, 1)
  assert.equal(fresh.plan.actions[0]!.kind, 'connect-repo')
  assert.equal(fresh.digest, await planDigest(fresh.plan))
  assert.deepEqual(JSON.parse(canonicalJson(fresh.plan)), fresh.plan)

  // Already connected -> zero mutating actions
  const connected = await createPlan(baseInput({ request: { kind: 'connect' } }))
  assert.equal(connected.plan.conflicts.length, 0)
  assert.equal(connected.plan.actions.length, 0)
})

test('restore refuses mismatched-remote existing folder, adopts remote-verified folder, and clones missing folder', async () => {
  const moonGarden: ProjectSpec = {
    schemaVersion: SCHEMA_VERSION,
    slug: 'moon-garden',
    name: 'Moon Garden',
    repoUrl: 'git@github.com:acme/moon-garden.git',
    baseRef: null,
    directory: 'games/moon-garden'
  }
  const remoteConfig = samplePrivateConfig({
    projects: [teapotProject(), moonGarden]
  })

  // 1) Mismatched remote in existing folder -> conflict, NO clone or register!
  const mismatched = await createPlan(
    baseInput({
      request: { kind: 'restore', cloneRoot: '/home/alice/src', projectSlugs: ['teapot'], botSlugs: [] },
      remoteConfig,
      existingFolders: {
        '/home/alice/src/teapot': {
          exists: true,
          isEmpty: false,
          isGitRepo: true,
          remoteUrl: 'https://github.com/other-org/wrong-repo.git'
        }
      }
    })
  )
  assert.equal(mismatched.plan.actions.length, 0)
  assert.equal(mismatched.plan.conflicts.length, 1)
  assert.match(mismatched.plan.conflicts[0]!.message, /different Git remote/)

  // 2) Existing folder with SSH remote equivalent to HTTPS config -> remote-verified, only registers!
  //    AND missing folder for moon-garden -> clones + registers!
  const mixed = await createPlan(
    baseInput({
      request: { kind: 'restore', cloneRoot: 'C:\\dev', projectSlugs: ['moon-garden', 'teapot'], botSlugs: [] },
      remoteConfig,
      platform: 'win32',
      settings: {
        privateRepoUrl: 'https://github.com/acme/menagerie-private.git',
        backupParentDir: null,
        orcaCliPath: null
      },
      existingFolders: {
        'C:\\dev\\teapot': {
          exists: true,
          isEmpty: false,
          isGitRepo: true,
          remoteUrl: 'git@github.com:ACME/Teapot.git'
        },
        'C:\\dev\\games\\moon-garden': {
          exists: false,
          isEmpty: true,
          isGitRepo: false,
          remoteUrl: null
        }
      }
    })
  )
  assert.equal(mixed.plan.conflicts.length, 0)
  assert.deepEqual(
    mixed.plan.actions.map((a) => [a.kind, a.projectSlug, a.paths]),
    [
      ['clone-project', 'moon-garden', ['C:\\dev\\games\\moon-garden']],
      ['register-project', 'moon-garden', ['C:\\dev\\games\\moon-garden']],
      ['register-project', 'teapot', ['C:\\dev\\teapot']]
    ]
  )
})

test('restore emits needsUser offer-bot checklist for missing bots and never treats OrcaBot.choices === null as defaults', async () => {
  // Missing bot -> offer-bot with needsUser: true
  const missing = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      orcaBots: []
    })
  )
  assert.equal(missing.plan.conflicts.length, 0)
  assert.equal(missing.plan.actions.length, 1)
  assert.equal(missing.plan.actions[0]!.kind, 'offer-bot')
  assert.equal(missing.plan.actions[0]!.needsUser, true)
  assert.equal(missing.effects.botOffers.length, 1)
  assert.equal(missing.effects.botOffers[0]!.name, 'Fern')

  // Existing bot with choices === null and manifest having explicit 'self' / 'chat':
  // Must NOT skip them assuming choices === null means defaults!
  const selfChatConfig = samplePrivateConfig({
    bots: [
      {
        binding: { schemaVersion: SCHEMA_VERSION, slug: 'fern', source: { kind: 'private' } },
        blueprint: {
          ...fernBlueprint(),
          manifest: fernManifest({
            model: null,
            effort: null,
            codeWork: 'self',
            questions: 'chat',
            tools: []
          })
        },
        memory: { index: null, files: [] }
      }
    ]
  })
  const orcaBotNullChoices: OrcaBot = {
    id: 'bot-1',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const withExplicitChoices = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      remoteConfig: selfChatConfig,
      orcaBots: [orcaBotNullChoices],
      localBotFiles: {
        'bot-1': {
          soul: fernBlueprint().soul,
          skills: fernBlueprint().skills,
          memory: { index: null, files: [] }
        }
      }
    })
  )
  assert.equal(withExplicitChoices.plan.actions.length, 1)
  assert.equal(withExplicitChoices.plan.actions[0]!.kind, 'configure-bot')
  assert.equal(withExplicitChoices.plan.actions[0]!.needsUser, true)
  assert.equal(withExplicitChoices.plan.actions[0]!.summary,
    'In Bot Settings for "Fern", turn off "Use worker agents" and turn off "Track tasks and questions".')
  assert.deepEqual(withExplicitChoices.effects.botUpdates, [])

  // Existing bot with choices === null and manifest having null codeWork/questions:
  // Must NOT emit 'default' resets or spurious configure-bot!
  const nullChoicesConfig = samplePrivateConfig({
    bots: [
      {
        binding: { schemaVersion: SCHEMA_VERSION, slug: 'fern', source: { kind: 'private' } },
        blueprint: {
          ...fernBlueprint(),
          manifest: fernManifest({
            model: null,
            effort: null,
            codeWork: null,
            questions: null,
            tools: []
          })
        },
        memory: { index: null, files: [] }
      }
    ]
  })
  const noSpuriousReset = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      remoteConfig: nullChoicesConfig,
      orcaBots: [orcaBotNullChoices],
      localBotFiles: {
        'bot-1': {
          soul: fernBlueprint().soul,
          skills: fernBlueprint().skills,
          memory: { index: null, files: [] }
        }
      }
    })
  )
  assert.equal(noSpuriousReset.plan.actions.length, 0)
  assert.equal(noSpuriousReset.effects.botUpdates.length, 0)
})

test('restore merges MEMORY.md with forgetFacts, preserves local facts when base is null, and reports SOUL.md conflict', async () => {
  const orcaBot: OrcaBot = {
    id: 'bot-1',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: { codeWork: 'workers', questions: 'needs-you' }
  }
  const baseFiles: LocalBotFiles = {
    soul: 'Waters the imaginary plants.\n',
    skills: fernBlueprint().skills,
    memory: {
      index: '- [Cactus](memory/cactus.md): needs little water\n- Obsolete fact\n',
      files: samplePrivateConfig().bots[0]!.memory.files
    }
  }
  const localFiles: LocalBotFiles = {
    soul: 'Waters the imaginary plants.\n',
    skills: fernBlueprint().skills,
    memory: {
      index:
        '- [Cactus](memory/cactus.md): needs little water\n- Obsolete fact\n- Local-only note\n',
      files: samplePrivateConfig().bots[0]!.memory.files
    }
  }

  const matchedLocalState: LocalState = {
    schemaVersion: SCHEMA_VERSION,
    lastSyncedCommit: COMMIT_A,
    lastSyncedAt: 1000,
    projects: [],
    bots: [{ slug: 'fern', orcaBotId: 'bot-1', syncedDigest: null }]
  }

  // With base present and matching LocalState bot id: remote deleted `- Obsolete fact` -> forgetFacts contains it, local note survives!
  const withBase = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      localState: matchedLocalState,
      orcaBots: [orcaBot],
      localBotFiles: { 'bot-1': localFiles },
      localBotTools: { 'bot-1': ['almanac', 'watering-can'] },
      baseBotFiles: { fern: baseFiles }
    })
  )
  assert.equal(withBase.plan.conflicts.length, 0)
  const writeAction = withBase.plan.actions.find((a) => a.kind === 'write-bot-files')
  assert.ok(writeAction)
  assert.deepEqual(writeAction.paths, ['MEMORY.md'])
  assert.deepEqual(withBase.effects.botUpdates[0]!.forgetFacts, ['- Obsolete fact'])
  assert.equal(
    withBase.effects.botUpdates[0]!.filesToWrite?.memory?.index,
    '- [Cactus](memory/cactus.md): needs little water\n- Local-only note\n'
  )

  // With base === null (first sync / reinstall): NEVER infer deletion of `- Obsolete fact`!
  const withoutBase = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      localState: matchedLocalState,
      orcaBots: [orcaBot],
      localBotFiles: { 'bot-1': localFiles },
      localBotTools: { 'bot-1': ['almanac', 'watering-can'] },
      baseBotFiles: { fern: null }
    })
  )
  assert.equal(withoutBase.plan.conflicts.length, 0)
  assert.deepEqual(withoutBase.effects.botUpdates[0]?.forgetFacts ?? [], [])
  assert.equal(
    withoutBase.plan.actions.some((a) => a.kind === 'write-bot-files'),
    false
  )

  // Divergent SOUL.md edits on both sides -> explicit conflict blocks write-bot-files!
  const soulConflict = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      localState: matchedLocalState,
      remoteConfig: samplePrivateConfig({
        bots: [
          {
            ...samplePrivateConfig().bots[0]!,
            blueprint: fernBlueprint('Remote edited SOUL.\n')
          }
        ]
      }),
      orcaBots: [orcaBot],
      localBotFiles: { 'bot-1': { ...localFiles, soul: 'Local edited SOUL.\n' } },
      localBotTools: { 'bot-1': ['almanac', 'watering-can'] },
      baseBotFiles: { fern: baseFiles }
    })
  )
  assert.equal(soulConflict.plan.conflicts.length, 1)
  assert.equal(soulConflict.plan.conflicts[0]!.path, 'bots/fern/SOUL.md')
  assert.equal(
    soulConflict.plan.actions.some((a) => a.kind === 'write-bot-files'),
    false
  )
})

test('restore is strictly idempotent when local state already matches desired remote state', async () => {
  const localFiles: LocalBotFiles = {
    soul: fernBlueprint().soul,
    skills: fernBlueprint().skills,
    memory: samplePrivateConfig().bots[0]!.memory
  }
  const syncedDigest = await botFilesDigest(localFiles)
  const localState: LocalState = {
    schemaVersion: SCHEMA_VERSION,
    lastSyncedCommit: COMMIT_A,
    lastSyncedAt: 1000,
    projects: [{ slug: 'teapot', orcaRepoId: 'repo-1', path: '/home/alice/src/teapot' }],
    bots: [{ slug: 'fern', orcaBotId: 'bot-1', syncedDigest }]
  }
  const orcaRepo: OrcaRepo = {
    id: 'repo-1',
    name: 'Teapot',
    path: '/home/alice/src/teapot',
    kind: 'git',
    remoteUrl: 'git@github.com:acme/teapot.git'
  }
  const orcaBot: OrcaBot = {
    id: 'bot-1',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }

  const secondPlan = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: ['teapot'], botSlugs: ['fern'] },
      localState,
      orcaRepos: [orcaRepo],
      orcaBots: [orcaBot],
      localBotFiles: { 'bot-1': localFiles },
      localBotTools: { 'bot-1': ['almanac', 'watering-can'] },
      existingFolders: {
        '/home/alice/src/teapot': {
          exists: true,
          isEmpty: false,
          isGitRepo: true,
          remoteUrl: 'git@github.com:acme/teapot.git'
        }
      },
      baseBotFiles: { fern: localFiles },
      baseBotManifests: { fern: fernManifest() }
    })
  )
  assert.equal(secondPlan.plan.conflicts.length, 0)
  assert.equal(secondPlan.plan.actions.length, 0)
  assert.equal(secondPlan.effects.projectClones.length, 0)
  assert.equal(secondPlan.effects.projectRegistrations.length, 0)
  assert.equal(secondPlan.effects.botUpdates.length, 0)
  assert.equal(secondPlan.digest, await planDigest(secondPlan.plan))
})

test('save plans workspace blueprint PR bound to workspaceBaseRevision and menagerie/<slug>-<short-id> branch, and is idempotent', async () => {
  const ottoBot: OrcaBot = {
    id: 'bot-otto',
    name: 'Otto',
    agent: 'codex',
    paused: false,
    choices: null
  }
  const updatedOttoFiles: LocalBotFiles = {
    soul: 'Reviews changes to the fictional teapot carefully.\n',
    skills: ottoBlueprint().skills,
    memory: { index: '- Remember to inspect the spout\n', files: [] }
  }
  const saveInput = baseInput({
    request: {
      kind: 'save',
      projects: [],
      bots: [
        {
          orcaBotId: 'bot-otto',
          slug: 'otto',
          source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/otto' },
          manifest: null
        }
      ]
    },
    localState: {
      schemaVersion: SCHEMA_VERSION,
      lastSyncedCommit: COMMIT_A,
      lastSyncedAt: 1000,
      projects: [],
      bots: [{ slug: 'otto', orcaBotId: 'bot-otto', syncedDigest: null }]
    },
    orcaBots: [ottoBot],
    localBotFiles: { 'bot-otto': updatedOttoFiles },
    workspaceSources: {
      otto: {
        baseRef: 'main',
        workspaceBaseRevision: COMMIT_WS,
        blueprint: ottoBlueprint(),
        shortId: null
      }
    },
    baseBotFiles: {
      otto: {
        soul: ottoBlueprint().soul,
        skills: ottoBlueprint().skills,
        memory: { index: null, files: [] }
      }
    }
  })

  const first = await createPlan(saveInput)
  const repeat = await createPlan(saveInput)
  assert.equal(first.plan.conflicts.length, 0)
  assert.equal(first.digest, repeat.digest, 'plan digest must be deterministic')
  assert.equal(first.digest, await planDigest(first.plan))
  assert.deepEqual(JSON.parse(canonicalJson(first.plan)), first.plan)

  // Must bind workspace publication to workspaceBaseRevision + menagerie/otto-<short-id>.
  assert.equal(first.plan.workspacePublications.length, 1)
  const pub = first.plan.workspacePublications[0]!
  assert.ok(parseWorkspacePublication(pub).ok)
  assert.equal(pub.workspaceBaseRevision, COMMIT_WS)
  assert.equal(pub.baseRef, 'main')
  assert.equal(pub.path, '.menagerie/bots/otto')
  assert.match(pub.branch, /^menagerie\/otto-[a-z0-9]{6,12}$/)

  // Workspace blueprint never leaks memory, while private repo gets MEMORY.md and blueprint: null!
  const published = first.effects.workspaceBlueprints[0]!
  assert.equal(published.pullRequestUrl, `https://github.com/acme/teapot/pull/new/${pub.branch}`)
  assert.equal(published.blueprint.soul, updatedOttoFiles.soul)
  const nextOttoPrivate = first.effects.nextPrivateConfig!.bots.find(
    (b) => b.binding.slug === 'otto'
  )!
  assert.equal(nextOttoPrivate.blueprint, null)
  assert.equal(nextOttoPrivate.memory.index, '- Remember to inspect the spout\n')

  // Changing workspaceBaseRevision MUST change the plan digest!
  const movedRev = await createPlan({
    ...saveInput,
    workspaceSources: {
      otto: {
        baseRef: 'main',
        workspaceBaseRevision: COMMIT_B,
        blueprint: ottoBlueprint(),
        shortId: null
      }
    }
  })
  assert.notEqual(movedRev.digest, first.digest)

  // Explicit shortId works too.
  const explicitShort = await createPlan({
    ...saveInput,
    workspaceSources: {
      otto: {
        baseRef: 'main',
        workspaceBaseRevision: COMMIT_WS,
        blueprint: ottoBlueprint(),
        shortId: 'abc123'
      }
    }
  })
  assert.equal(explicitShort.plan.workspacePublications[0]!.branch, publicationBranch('otto', 'abc123'))

  // Idempotent save: once remote config and workspace blueprint match local -> zero actions!
  const idempotent = await createPlan({
    ...saveInput,
    remoteConfig: first.effects.nextPrivateConfig!,
    workspaceSources: {
      otto: {
        baseRef: 'main',
        workspaceBaseRevision: COMMIT_WS,
        blueprint: published.blueprint,
        shortId: null
      }
    },
    baseBotFiles: { otto: updatedOttoFiles }
  })
  assert.equal(idempotent.plan.conflicts.length, 0)
  assert.equal(idempotent.plan.actions.length, 0)
  assert.equal(idempotent.plan.workspacePublications.length, 0)

  const repair = await createPlan({
    ...saveInput,
    remoteConfig: first.effects.nextPrivateConfig!,
    workspaceSources: { otto: { baseRef: 'main', workspaceBaseRevision: COMMIT_WS,
      blueprint: published.blueprint, shortId: null, projectManifestMissing: true } },
    baseBotFiles: { otto: updatedOttoFiles }
  })
  assert.deepEqual(repair.plan.actions.map(action => action.paths), [['.menagerie/menagerie.json']])
  assert.match(repair.plan.actions[0]!.summary, /project index/)
  assert.notEqual(repair.digest, idempotent.digest)
})

test('save captures projects and private bots, preserves canonical URLs across SSH/HTTPS, and supports custom digestFn', async () => {
  const newRepo: OrcaRepo = {
    id: 'repo-mg',
    name: 'Moon Garden',
    path: '/home/alice/src/games/moon-garden',
    kind: 'git',
    remoteUrl: 'https://github.com/acme/moon-garden.git'
  }
  const existingTeapotSsh: OrcaRepo = {
    id: 'repo-tp',
    name: 'Teapot',
    path: '/home/alice/src/teapot',
    kind: 'git',
    remoteUrl: 'git@github.com:ACME/Teapot.git'
  }
  const fernBot: OrcaBot = {
    id: 'bot-fern',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const updatedFernFiles: LocalBotFiles = {
    soul: 'Waters all imaginary plants.\n',
    skills: fernBlueprint().skills,
    memory: {
      index: '- [Cactus](memory/cactus.md): needs little water\n- New local fact\n',
      files: samplePrivateConfig().bots[0]!.memory.files
    }
  }

  const saved = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [
          { orcaRepoId: 'repo-mg', slug: 'moon-garden' },
          { orcaRepoId: 'repo-tp', slug: 'teapot' }
        ],
        bots: [
          {
            orcaBotId: 'bot-fern',
            slug: 'fern',
            source: { kind: 'private' },
            manifest: null
          }
        ]
      },
      orcaRepos: [newRepo, existingTeapotSsh],
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: COMMIT_A,
        lastSyncedAt: 1000,
        projects: [],
        bots: [{ slug: 'fern', orcaBotId: 'bot-fern', syncedDigest: null }]
      },
      orcaBots: [fernBot],
      localBotFiles: { 'bot-fern': updatedFernFiles },
      baseBotFiles: {
        fern: {
          soul: fernBlueprint().soul,
          skills: fernBlueprint().skills,
          memory: samplePrivateConfig().bots[0]!.memory
        }
      }
    })
  )

  assert.equal(saved.plan.conflicts.length, 0)
  assert.deepEqual(
    saved.plan.actions.map((a) => a.kind),
    ['write-config', 'commit-and-push']
  )
  // Teapot preserved its existing HTTPS URL despite local SSH clone -> no spurious teapot.json churn!
  assert.ok(!saved.effects.privateConfigChangedPaths.includes('projects/teapot.json'))
  assert.ok(saved.effects.privateConfigChangedPaths.includes('projects/moon-garden.json'))
  assert.ok(saved.effects.privateConfigChangedPaths.includes('bots/fern/blueprint/SOUL.md'))
  assert.ok(saved.effects.privateConfigChangedPaths.includes('bots/fern/MEMORY.md'))

  const capturedMg = saved.effects.nextPrivateConfig!.projects.find((p) => p.slug === 'moon-garden')!
  assert.equal(capturedMg.directory, 'moon-garden')

  // Injected digestFn is used consistently for localDigest and plan digest.
  let digestCalls = 0
  const custom = await createPlan(
    baseInput({
      request: { kind: 'connect' },
      digestFn: async () => {
        digestCalls += 1
        return `sha256:${'f'.repeat(64)}`
      }
    })
  )
  assert.equal(digestCalls, 2)
  assert.equal(custom.plan.localDigest, `sha256:${'f'.repeat(64)}`)
  assert.equal(custom.digest, `sha256:${'f'.repeat(64)}`)
})

test('restore adds missing bot tools, switches agent with model/effort, and detects non-null choices drift', async () => {
  const orcaBot: OrcaBot = {
    id: 'bot-1',
    name: 'Fern',
    agent: 'codex',
    paused: false,
    choices: { codeWork: 'self', questions: 'needs-you' }
  }
  const localFiles: LocalBotFiles = {
    soul: fernBlueprint().soul,
    skills: fernBlueprint().skills,
    memory: samplePrivateConfig().bots[0]!.memory
  }

  const res = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      orcaBots: [orcaBot],
      localBotFiles: { 'bot-1': localFiles },
      localBotTools: { 'bot-1': ['ALMANAC'] },
      baseBotFiles: { fern: localFiles }
    })
  )

  assert.equal(res.plan.conflicts.length, 0)
  assert.deepEqual(
    res.plan.actions.map((a) => [a.kind, a.id]),
    [
      ['configure-bot', 'configure-bot:fern'],
      ['configure-bot', 'work-choices:fern'],
      ['add-bot-tool', 'add-bot-tool:fern:watering-can']
    ]
  )
  const update = res.effects.botUpdates[0]!
  assert.deepEqual(update.launch, {
    agent: 'claude',
    model: 'example-model-1',
    effort: 'high'
  })
  assert.equal(res.plan.actions[0]!.needsUser, false)
  assert.equal(res.plan.actions[1]!.needsUser, true)
  assert.equal(res.plan.actions[1]!.summary, 'In Bot Settings for "Fern", turn on "Use worker agents".')
  assert.deepEqual(update.toolsToAdd, [
    { name: 'watering-can', target: 'npx -y @example/watering-can' }
  ])
  const addToolAction = res.plan.actions.find((a) => a.kind === 'add-bot-tool')!
  assert.match(addToolAction.summary, /watering-can/)
  assert.match(addToolAction.summary, /command: npx -y @example\/watering-can/)
})

// --- Regression tests for B1-B10, N1, and N2 ---

test('B1: save with missing destination blueprint, changed source, or new private bot never infers deletions', async () => {
  const fernBot: OrcaBot = {
    id: 'bot-fern',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const localFiles: LocalBotFiles = {
    soul: 'Waters the imaginary plants.\n',
    skills: fernBlueprint().skills,
    memory: {
      index: '- [Cactus](memory/cactus.md): needs little water\n',
      files: samplePrivateConfig().bots[0]!.memory.files
    }
  }
  const matchingState: LocalState = {
    schemaVersion: SCHEMA_VERSION,
    lastSyncedCommit: COMMIT_A,
    lastSyncedAt: 1000,
    projects: [],
    bots: [{ slug: 'fern', orcaBotId: 'bot-fern', syncedDigest: null }]
  }

  // Case 1: Switching fern from `private` to `workspace` where workspace destination blueprint is null.
  // Stale baseBotFiles MUST NOT cause SOUL.md or skills/** to be deleted!
  const movedToWorkspace = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-fern',
            slug: 'fern',
            source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/fern' },
            manifest: fernManifest()
          }
        ]
      },
      localState: matchingState,
      orcaBots: [fernBot],
      localBotFiles: { 'bot-fern': localFiles },
      workspaceSources: {
        fern: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: null,
          shortId: 'abc123'
        }
      },
      baseBotFiles: { fern: localFiles }
    })
  )
  assert.equal(movedToWorkspace.plan.conflicts.length, 0)
  assert.equal(movedToWorkspace.effects.workspaceBlueprints.length, 1)
  assert.equal(movedToWorkspace.effects.workspaceBlueprints[0]!.blueprint.soul, localFiles.soul)
  assert.deepEqual(
    movedToWorkspace.effects.workspaceBlueprints[0]!.blueprint.skills,
    localFiles.skills
  )

  // Case 2: Saving a bot that does not exist yet in the private repo (`existingBot === null`)
  // even when stale `baseBotFiles` is present -> memory must survive (no inferred deletions)!
  const newPrivateBot = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-fern',
            slug: 'fern',
            source: { kind: 'private' },
            manifest: fernManifest()
          }
        ]
      },
      remoteConfig: samplePrivateConfig({ bots: [] }),
      localState: matchingState,
      orcaBots: [fernBot],
      localBotFiles: { 'bot-fern': localFiles },
      baseBotFiles: { fern: localFiles }
    })
  )
  assert.equal(newPrivateBot.plan.conflicts.length, 0)
  const savedFern = newPrivateBot.effects.nextPrivateConfig!.bots.find(
    (b) => b.binding.slug === 'fern'
  )!
  assert.equal(savedFern.memory.index, localFiles.memory.index)
  assert.deepEqual(savedFern.memory.files, localFiles.memory.files)
  assert.deepEqual(savedFern.blueprint!.skills, localFiles.skills)
})

test('B2: stale base is ignored when Orca bot was deleted and recreated with a new id', async () => {
  const oldState: LocalState = {
    schemaVersion: SCHEMA_VERSION,
    lastSyncedCommit: COMMIT_A,
    lastSyncedAt: 1000,
    projects: [],
    bots: [{ slug: 'fern', orcaBotId: 'bot-old', syncedDigest: null }]
  }
  const recreatedBot: OrcaBot = {
    id: 'bot-new',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: { codeWork: 'workers', questions: 'needs-you' }
  }
  const staleBase: LocalBotFiles = {
    soul: fernBlueprint().soul,
    skills: fernBlueprint().skills,
    memory: {
      index: '- [Cactus](memory/cactus.md): needs little water\n- Obsolete fact\n',
      files: samplePrivateConfig().bots[0]!.memory.files
    }
  }
  const recreatedLocalFiles: LocalBotFiles = {
    soul: '',
    skills: [],
    memory: { index: '- Obsolete fact\n', files: [] }
  }

  // On restore: recreated bot id !== 'bot-old' -> base is treated as null -> no forgetFacts inferred!
  const restoreRes = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      localState: oldState,
      orcaBots: [recreatedBot],
      localBotFiles: { 'bot-new': recreatedLocalFiles },
      localBotTools: { 'bot-new': ['almanac', 'watering-can'] },
      baseBotFiles: { fern: staleBase }
    })
  )
  assert.equal(restoreRes.plan.conflicts.length, 0)
  assert.deepEqual(restoreRes.effects.botUpdates[0]!.forgetFacts, [])
  assert.equal(
    restoreRes.effects.botUpdates[0]!.filesToWrite?.memory?.index,
    '- [Cactus](memory/cactus.md): needs little water\n- Obsolete fact\n'
  )

  // On save: recreated bot missing cactus memory must NOT delete remote cactus memory!
  const saveRes = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-new',
            slug: 'fern',
            source: { kind: 'private' },
            manifest: null
          }
        ]
      },
      localState: oldState,
      orcaBots: [recreatedBot],
      localBotFiles: {
        'bot-new': {
          soul: fernBlueprint().soul,
          skills: [],
          memory: { index: '- Brand new local fact\n', files: [] }
        }
      },
      baseBotFiles: { fern: staleBase }
    })
  )
  assert.equal(saveRes.plan.conflicts.length, 0)
  const savedFern = saveRes.effects.nextPrivateConfig!.bots.find((b) => b.binding.slug === 'fern')!
  assert.equal(
    savedFern.memory.index,
    '- [Cactus](memory/cactus.md): needs little water\n- Brand new local fact\n'
  )
  assert.equal(savedFern.memory.files.length, 1)
  assert.equal(savedFern.blueprint!.skills.length, 1)
})

test('B3: fresh-machine restore fast-forwards initial/placeholder SOUL.md cleanly while keeping real-edit conflicts', async () => {
  const orcaBot: OrcaBot = {
    id: 'bot-fresh',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: { codeWork: 'workers', questions: 'needs-you' }
  }
  const remoteSoul = 'Waters the imaginary plants.\n\nFern is a fictional example bot.\n'
  const remoteConfig = samplePrivateConfig({
    bots: [
      {
        ...samplePrivateConfig().bots[0]!,
        blueprint: fernBlueprint(remoteSoul)
      }
    ]
  })

  for (const initialSoul of [
    '',
    '  \n',
    '# Fern\n\nDescribe Fern here.\n',
    'Waters the imaginary plants.\n'
  ]) {
    const res = await createPlan(
      baseInput({
        request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
        remoteConfig,
        orcaBots: [orcaBot],
        localBotFiles: {
          'bot-fresh': {
            soul: initialSoul,
            skills: [],
            memory: { index: null, files: [] }
          }
        },
        localBotTools: { 'bot-fresh': ['almanac', 'watering-can'] },
        baseBotFiles: {}
      })
    )
    assert.equal(res.plan.conflicts.length, 0, `expected clean restore for ${JSON.stringify(initialSoul)}`)
    assert.equal(res.effects.botUpdates[0]!.filesToWrite?.soul, remoteSoul)
  }

  // Real user edits in local SOUL.md on first sync (base === null) MUST still conflict!
  const edited = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      remoteConfig,
      orcaBots: [orcaBot],
      localBotFiles: {
        'bot-fresh': {
          soul: '# Fern\n\nNever water after midnight.\n',
          skills: [],
          memory: { index: null, files: [] }
        }
      },
      localBotTools: { 'bot-fresh': ['almanac', 'watering-can'] },
      baseBotFiles: {}
    })
  )
  assert.equal(edited.plan.conflicts.length, 1)
  assert.equal(edited.plan.conflicts[0]!.path, 'bots/fern/SOUL.md')
  assert.match(edited.plan.conflicts[0]!.message, /both_added/)
})

test('B4: expectedLocalDigest hashes raw BotFileStore.read output preserving CRLF and unsorted file order', async () => {
  const orcaBot: OrcaBot = {
    id: 'bot-win',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: { codeWork: 'workers', questions: 'needs-you' }
  }
  const rawLocalFiles: LocalBotFiles = {
    soul: 'Waters the imaginary plants.\r\n',
    skills: [
      {
        path: 'skills/z-extra/SKILL.md',
        encoding: 'utf8',
        content: 'Extra skill.\r\n',
        executable: false
      },
      {
        path: 'skills/watering/SKILL.md',
        encoding: 'utf8',
        content: 'Water the driest plant first.\r\n',
        executable: false
      }
    ],
    memory: {
      index: '- [Cactus](memory/cactus.md): needs little water\r\n',
      files: [
        {
          path: 'memory/z-note.md',
          encoding: 'utf8',
          content: 'Note.\r\n',
          executable: false
        },
        {
          path: 'memory/cactus.md',
          encoding: 'utf8',
          content: 'The imaginary cactus is watered once a month.\r\n',
          executable: false
        }
      ]
    }
  }
  const remoteConfig = samplePrivateConfig({
    bots: [
      {
        ...samplePrivateConfig().bots[0]!,
        blueprint: fernBlueprint('Updated remote soul.\n')
      }
    ]
  })
  const matchingState: LocalState = {
    schemaVersion: SCHEMA_VERSION,
    lastSyncedCommit: COMMIT_A,
    lastSyncedAt: 1000,
    projects: [],
    bots: [{ slug: 'fern', orcaBotId: 'bot-win', syncedDigest: null }]
  }

  const res = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      remoteConfig,
      localState: matchingState,
      orcaBots: [orcaBot],
      localBotFiles: { 'bot-win': rawLocalFiles },
      localBotTools: { 'bot-win': ['almanac', 'watering-can'] },
      baseBotFiles: { fern: rawLocalFiles }
    })
  )
  assert.equal(res.plan.conflicts.length, 0)
  const expectedRaw = await digestOf(rawLocalFiles)
  const normalized = await botFilesDigest(rawLocalFiles)
  assert.notEqual(expectedRaw, normalized)
  assert.equal(res.effects.botUpdates[0]!.expectedLocalDigest, expectedRaw)
})

test('B5: save fails closed when remoteConfig is null while private repo already has headCommit', async () => {
  const fernBot: OrcaBot = {
    id: 'bot-fern',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const res = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-fern',
            slug: 'fern',
            source: { kind: 'private' },
            manifest: fernManifest()
          }
        ]
      },
      remoteConfig: null,
      repoStatus: {
        path: '/home/alice/.menagerie/config',
        headCommit: COMMIT_A,
        ahead: 0,
        behind: 0,
        dirty: false
      },
      orcaBots: [fernBot],
      localBotFiles: {
        'bot-fern': {
          soul: fernBlueprint().soul,
          skills: fernBlueprint().skills,
          memory: { index: null, files: [] }
        }
      }
    })
  )
  assert.equal(res.plan.actions.length, 0)
  assert.equal(res.plan.workspacePublications.length, 0)
  assert.equal(res.effects.nextPrivateConfig, null)
  assert.ok(res.plan.conflicts.some((c) => c.path === 'repo' && /existing commits/.test(c.message)))
})

test('B6: restore does not skip configure-bot via lastSyncedCommit for workspace or private bots', async () => {
  // Workspace bot updated its model/choices in the workspace repo while private repo lastSyncedCommit did not move!
  const updatedOttoBp: BotBlueprint = {
    ...ottoBlueprint(),
    manifest: ottoManifest({
      model: 'gpt-5-codex',
      effort: 'high',
      codeWork: 'workers',
      questions: 'needs-you'
    })
  }
  const ottoLocalFiles: LocalBotFiles = {
    soul: updatedOttoBp.soul,
    skills: updatedOttoBp.skills,
    memory: { index: null, files: [] }
  }
  const syncedState: LocalState = {
    schemaVersion: SCHEMA_VERSION,
    lastSyncedCommit: COMMIT_A,
    lastSyncedAt: 1000,
    projects: [],
    bots: [
      {
        slug: 'otto',
        orcaBotId: 'bot-otto',
        syncedDigest: await botFilesDigest(ottoLocalFiles)
      }
    ]
  }
  const ottoBot: OrcaBot = {
    id: 'bot-otto',
    name: 'Otto',
    agent: 'codex',
    paused: false,
    choices: null
  }

  const res = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['otto'] },
      localState: syncedState,
      orcaBots: [ottoBot],
      localBotFiles: { 'bot-otto': ottoLocalFiles },
      workspaceSources: {
        otto: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: updatedOttoBp,
          shortId: null
        }
      },
      baseBotFiles: { otto: ottoLocalFiles }
    })
  )
  assert.equal(res.plan.conflicts.length, 0)
  assert.deepEqual(
    res.plan.actions.map((a) => [a.id, a.needsUser]),
    [['configure-bot:otto', false], ['work-choices:otto', true]]
  )
  assert.deepEqual(res.effects.botUpdates[0]!.launch, {
    agent: null,
    model: 'gpt-5-codex',
    effort: 'high'
  })
  assert.equal(res.plan.actions[1]!.summary,
    'In Bot Settings for "Otto", turn on "Use worker agents" and turn on "Track tasks and questions".')
})

test('B7: plan digest covers workspace blueprint/revision on restore and baseBotFiles on both save and restore', async () => {
  const ottoBot: OrcaBot = {
    id: 'bot-otto',
    name: 'Otto',
    agent: 'codex',
    paused: false,
    choices: null
  }
  const ottoFiles: LocalBotFiles = {
    soul: ottoBlueprint().soul,
    skills: ottoBlueprint().skills,
    memory: { index: null, files: [] }
  }
  const restoreBase = baseInput({
    request: { kind: 'restore', projectSlugs: [], botSlugs: ['otto'] },
    orcaBots: [ottoBot],
    localBotFiles: { 'bot-otto': ottoFiles },
    workspaceSources: {
      otto: {
        baseRef: 'main',
        workspaceBaseRevision: COMMIT_WS,
        blueprint: {
          ...ottoBlueprint(),
          manifest: ottoManifest({
            tools: [{ kind: 'command', name: 'lint', command: 'npx lint-v1' }]
          })
        },
        shortId: null
      }
    },
    baseBotFiles: { otto: ottoFiles }
  })

  const r1 = await createPlan(restoreBase)
  // Changing a workspace tool command MUST change restore digest!
  const rToolChanged = await createPlan({
    ...restoreBase,
    workspaceSources: {
      otto: {
        baseRef: 'main',
        workspaceBaseRevision: COMMIT_WS,
        blueprint: {
          ...ottoBlueprint(),
          manifest: ottoManifest({
            tools: [{ kind: 'command', name: 'lint', command: 'npx lint-v2' }]
          })
        },
        shortId: null
      }
    }
  })
  assert.notEqual(r1.digest, rToolChanged.digest)

  // Changing workspaceBaseRevision MUST change restore digest!
  const rRevChanged = await createPlan({
    ...restoreBase,
    workspaceSources: {
      otto: {
        ...restoreBase.workspaceSources.otto!,
        workspaceBaseRevision: COMMIT_B
      }
    }
  })
  assert.notEqual(r1.digest, rRevChanged.digest)

  // Changing baseBotFiles MUST change restore digest!
  const rBaseChanged = await createPlan({
    ...restoreBase,
    baseBotFiles: { otto: { ...ottoFiles, memory: { index: '- Old base fact\n', files: [] } } }
  })
  assert.notEqual(r1.digest, rBaseChanged.digest)

  // Changing baseBotFiles MUST also change save digest!
  const saveBase = baseInput({
    request: {
      kind: 'save',
      projects: [],
      bots: [{ orcaBotId: 'bot-otto', slug: 'otto', source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/otto' }, manifest: null }]
    },
    orcaBots: [ottoBot],
    localBotFiles: { 'bot-otto': ottoFiles },
    workspaceSources: {
      otto: {
        baseRef: 'main',
        workspaceBaseRevision: COMMIT_WS,
        blueprint: ottoBlueprint(),
        shortId: null
      }
    },
    baseBotFiles: { otto: ottoFiles }
  })
  const s1 = await createPlan(saveBase)
  const sBaseChanged = await createPlan({
    ...saveBase,
    baseBotFiles: { otto: { ...ottoFiles, memory: { index: '- Different base\n', files: [] } } }
  })
  assert.notEqual(s1.digest, sBaseChanged.digest)
})

test('B8: case-colliding local bot files produce a blocking conflict in save and restore', async () => {
  const fernBot: OrcaBot = {
    id: 'bot-1',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: { codeWork: 'workers', questions: 'needs-you' }
  }
  const collidingFiles: LocalBotFiles = {
    soul: fernBlueprint().soul,
    skills: fernBlueprint().skills,
    memory: {
      index: samplePrivateConfig().bots[0]!.memory.index,
      files: [
        { path: 'memory/Cactus.md', encoding: 'utf8', content: 'Upper\n', executable: false },
        { path: 'memory/cactus.md', encoding: 'utf8', content: 'Lower\n', executable: false }
      ]
    }
  }

  const restoreRes = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      orcaBots: [fernBot],
      localBotFiles: { 'bot-1': collidingFiles },
      localBotTools: { 'bot-1': ['almanac', 'watering-can'] }
    })
  )
  assert.ok(restoreRes.plan.conflicts.some((c) => /case_collision/.test(c.message)))
  assert.equal(restoreRes.plan.actions.some((a) => a.kind === 'write-bot-files'), false)

  const saveRes = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [{ orcaBotId: 'bot-1', slug: 'fern', source: { kind: 'private' }, manifest: null }]
      },
      orcaBots: [fernBot],
      localBotFiles: { 'bot-1': collidingFiles }
    })
  )
  assert.ok(saveRes.plan.conflicts.some((c) => /case_collision/.test(c.message)))
  assert.equal(saveRes.plan.actions.length, 0)
})

test('B9: restore emits a conflict when existing local bot files are unreadable or missing', async () => {
  const fernBot: OrcaBot = {
    id: 'bot-1',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const res = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      orcaBots: [fernBot],
      localBotFiles: { 'bot-1': null }
    })
  )
  assert.equal(res.plan.actions.length, 0)
  assert.equal(res.effects.botUpdates.length, 0)
  assert.equal(res.plan.conflicts.length, 1)
  assert.match(res.plan.conflicts[0]!.message, /could not be read/)
})

test('B10: save refuses to silently repoint an existing project slug to a different remote', async () => {
  const differentRepo: OrcaRepo = {
    id: 'repo-other',
    name: 'Teapot',
    path: '/home/alice/src/teapot',
    kind: 'git',
    remoteUrl: 'https://github.com/other-org/completely-different.git'
  }
  const res = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [{ orcaRepoId: 'repo-other', slug: 'teapot' }],
        bots: []
      },
      orcaRepos: [differentRepo]
    })
  )
  assert.equal(res.plan.actions.length, 0)
  assert.equal(res.effects.nextPrivateConfig, null)
  assert.equal(res.plan.conflicts.length, 1)
  assert.match(res.plan.conflicts[0]!.message, /different Git remote/)
})

test('N1: restore emits a conflict instead of cloning when target folder was not inspected', async () => {
  const res = await createPlan(
    baseInput({
      request: { kind: 'restore', cloneRoot: '/home/alice/src', projectSlugs: ['teapot'], botSlugs: [] },
      existingFolders: {}
    })
  )
  assert.equal(res.plan.actions.length, 0)
  assert.equal(res.effects.projectClones.length, 0)
  assert.equal(res.plan.conflicts.length, 1)
  assert.match(res.plan.conflicts[0]!.message, /not inspected/)
})

const staleProjectState: LocalState = {
  schemaVersion: SCHEMA_VERSION, lastSyncedCommit: COMMIT_A, lastSyncedAt: 1000, bots: [],
  projects: [{ slug: 'teapot', orcaRepoId: 'removed', path: '/old/teapot' }]
}

test('restore reuses a verified checkout registered under a new ID and refuses ambiguity', async () => {
  const repo: OrcaRepo = { id: 'new', name: 'Teapot', path: '/moved/tea', kind: 'git',
    remoteUrl: teapotProject().repoUrl }
  const input = baseInput({
    request: { kind: 'restore', projectSlugs: ['teapot'], botSlugs: [], cloneRoot: null },
    localState: staleProjectState, orcaRepos: [repo],
    existingFolders: { [repo.path]: { exists: true, isEmpty: false, isGitRepo: true, remoteUrl: repo.remoteUrl } }
  })
  const reused = await createPlan(input)
  assert.deepEqual(reused.plan.conflicts, [])
  assert.deepEqual(reused.plan.actions, [])
  assert.deepEqual(reused.effects.projectClones, [])
  assert.deepEqual(reused.effects.projectRegistrations, [])

  const mismatch = await createPlan({ ...input, existingFolders: {
    [repo.path]: { exists: true, isEmpty: false, isGitRepo: true, remoteUrl: 'https://github.com/acme/other.git' }
  } })
  assert.match(mismatch.plan.conflicts[0]!.message, /different Git remote/)
  const ambiguous = await createPlan({ ...input, orcaRepos: [repo, { ...repo, id: 'second', path: '/other' }] })
  assert.match(ambiguous.plan.conflicts[0]!.message, /Multiple Orca projects/)
})

test('restore previews and clones at the chosen destination after a registration disappears', async () => {
  const request = { kind: 'restore' as const, projectSlugs: ['teapot'], botSlugs: [], cloneRoot: '/new' }
  const input = baseInput({ request, localState: staleProjectState,
    existingFolders: { '/new/teapot': { exists: false, isEmpty: true, isGitRepo: false, remoteUrl: null } }
  })
  const { plan, effects } = await createPlan(input)
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(plan.actions.map(action => action.paths), [['/new/teapot'], ['/new/teapot']])
  assert.equal(effects.projectClones[0]!.targetPath, '/new/teapot')
  assert.equal(effects.projectRegistrations[0]!.targetPath, '/new/teapot')
  const missing = await createPlan({ ...input, request: { ...request, cloneRoot: null } })
  assert.match(missing.plan.conflicts[0]!.message, /Choose a folder/)
  assert.deepEqual(missing.effects.projectClones, [])
})

test('N2: restore emits a conflict when Orca registered repo moved away from LocalState targetPath', async () => {
  const localState: LocalState = {
    schemaVersion: SCHEMA_VERSION,
    lastSyncedCommit: COMMIT_A,
    lastSyncedAt: 1000,
    projects: [{ slug: 'teapot', orcaRepoId: 'repo-1', path: '/home/alice/old/teapot' }],
    bots: []
  }
  const movedRepo: OrcaRepo = {
    id: 'repo-1',
    name: 'Teapot',
    path: '/home/alice/moved/teapot',
    kind: 'git',
    remoteUrl: 'https://github.com/acme/teapot.git'
  }

  const res = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: ['teapot'], botSlugs: [] },
      localState,
      orcaRepos: [movedRepo],
      existingFolders: {
        '/home/alice/old/teapot': {
          exists: false,
          isEmpty: true,
          isGitRepo: false,
          remoteUrl: null
        }
      }
    })
  )
  assert.equal(res.plan.actions.length, 0)
  assert.equal(res.effects.projectClones.length, 0)
  assert.equal(res.plan.conflicts.length, 1)
  assert.match(res.plan.conflicts[0]!.message, /differs from target folder/)
})

test('R1: per-bot baseBotManifests enables strict zero-action idempotency without skipping unsynced bots or recreated bots', async () => {
  const fernFiles: LocalBotFiles = {
    soul: fernBlueprint().soul,
    skills: fernBlueprint().skills,
    memory: samplePrivateConfig().bots[0]!.memory
  }
  const desiredOttoManifest = ottoManifest({
    model: 'gpt-5-codex',
    effort: 'high',
    codeWork: 'workers',
    questions: 'needs-you'
  })
  const olderOttoManifest = ottoManifest({
    model: 'gpt-4-codex',
    effort: 'high',
    codeWork: 'workers',
    questions: 'needs-you'
  })
  const ottoFiles: LocalBotFiles = {
    soul: ottoBlueprint().soul,
    skills: ottoBlueprint().skills,
    memory: { index: null, files: [] }
  }

  // Bot A (fern) synced at COMMIT_B with current manifest, while Bot B (otto) still has an older
  // last-applied manifest even though global lastSyncedCommit is COMMIT_B!
  const syncedState: LocalState = {
    schemaVersion: SCHEMA_VERSION,
    lastSyncedCommit: COMMIT_B,
    lastSyncedAt: 2000,
    projects: [],
    bots: [
      { slug: 'fern', orcaBotId: 'bot-fern', syncedDigest: await botFilesDigest(fernFiles) },
      { slug: 'otto', orcaBotId: 'bot-otto', syncedDigest: await botFilesDigest(ottoFiles) }
    ]
  }
  const fernBot: OrcaBot = {
    id: 'bot-fern',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const ottoBot: OrcaBot = {
    id: 'bot-otto',
    name: 'Otto',
    agent: 'codex',
    paused: false,
    choices: null
  }

  const sharedInput = baseInput({
    request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern', 'otto'] },
    repoStatus: {
      path: '/home/alice/.menagerie/config',
      headCommit: COMMIT_B,
      ahead: 0,
      behind: 0,
      dirty: false
    },
    localState: syncedState,
    orcaBots: [fernBot, ottoBot],
    localBotFiles: { 'bot-fern': fernFiles, 'bot-otto': ottoFiles },
    localBotTools: { 'bot-fern': ['almanac', 'watering-can'], 'bot-otto': [] },
    workspaceSources: {
      otto: {
        baseRef: 'main',
        workspaceBaseRevision: COMMIT_WS,
        blueprint: { ...ottoBlueprint(), manifest: desiredOttoManifest },
        shortId: null
      }
    },
    baseBotFiles: { fern: fernFiles, otto: ottoFiles },
    baseBotManifests: { fern: fernManifest(), otto: olderOttoManifest }
  })

  const res = await createPlan(sharedInput)
  assert.equal(res.plan.conflicts.length, 0)
  // Fern is strictly 0 actions; Otto still receives configure-bot for its updated model!
  assert.deepEqual(
    res.plan.actions.map((a) => [a.kind, a.botSlug]),
    [['configure-bot', 'otto']]
  )
  assert.equal(res.effects.botUpdates.length, 1)
  assert.equal(res.effects.botUpdates[0]!.botSlug, 'otto')
  assert.deepEqual(res.effects.botUpdates[0]!.launch, {
    agent: null,
    model: 'gpt-5-codex',
    effort: 'high'
  })
  assert.equal(res.plan.actions[0]!.needsUser, false)

  // Once Otto's baseBotManifests also matches desiredOttoManifest -> 0 actions total AND digest changes!
  const allSynced = await createPlan({
    ...sharedInput,
    baseBotManifests: { fern: fernManifest(), otto: desiredOttoManifest }
  })
  assert.equal(allSynced.plan.conflicts.length, 0)
  assert.equal(allSynced.plan.actions.length, 0)
  assert.notEqual(allSynced.digest, res.digest)

  // If Fern was recreated with a new Orca bot id, baseBotManifests.fern is ignored -> configure-bot IS emitted!
  const recreatedFern = await createPlan({
    ...sharedInput,
    orcaBots: [{ ...fernBot, id: 'bot-fern-recreated' }, ottoBot],
    localBotFiles: { 'bot-fern-recreated': fernFiles, 'bot-otto': ottoFiles },
    localBotTools: { 'bot-fern-recreated': ['almanac', 'watering-can'], 'bot-otto': [] },
    baseBotManifests: { fern: fernManifest(), otto: desiredOttoManifest }
  })
  assert.equal(recreatedFern.plan.conflicts.length, 0)
  assert.deepEqual(
    recreatedFern.plan.actions.map((a) => [a.id, a.needsUser]),
    [['configure-bot:fern', false], ['work-choices:fern', true]]
  )
  assert.deepEqual(recreatedFern.effects.botUpdates[0]!.launch, {
    agent: null,
    model: 'example-model-1',
    effort: 'high'
  })
  assert.equal(recreatedFern.plan.actions[1]!.summary,
    'In Bot Settings for "Fern", turn on "Use worker agents" and turn on "Track tasks and questions".')
})

// --- Menagerie v0.2.0 tests: optional purpose, visible backup folder, direct blueprint import ---

test('v0.2.0: save with purpose: null produces a valid v0.1.0 BotManifest and restores cleanly on a second machine with zero SOUL.md conflict', async () => {
  const piperBot: OrcaBot = {
    id: 'bot-piper',
    name: 'Piper',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const piperSoul = '# Piper\n\nHelps triage pull requests and review docs.\n\nKeep answers brief.\n'
  const piperFiles: LocalBotFiles = {
    soul: piperSoul,
    skills: [
      {
        path: 'skills/triage/SKILL.md',
        encoding: 'utf8',
        content: 'Label issues by area.\n',
        executable: false
      }
    ],
    memory: { index: null, files: [] }
  }

  // 1) Save a brand-new bot with purpose: null -> resolves from SOUL.md into valid v1 BotManifest.
  const savePrivate = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-piper',
            slug: 'piper',
            source: { kind: 'private' },
            manifest: {
              schemaVersion: SCHEMA_VERSION,
              slug: 'piper',
              name: 'Piper',
              purpose: null,
              agent: 'claude',
              model: null,
              effort: null,
              codeWork: null,
              questions: null,
              tools: []
            }
          }
        ]
      },
      remoteConfig: samplePrivateConfig({ bots: [] }),
      orcaBots: [piperBot],
      localBotFiles: { 'bot-piper': piperFiles }
    })
  )
  assert.equal(savePrivate.plan.conflicts.length, 0)
  const savedPiper = savePrivate.effects.nextPrivateConfig!.bots.find(
    (b) => b.binding.slug === 'piper'
  )!
  assert.ok(savedPiper.blueprint)
  assert.equal(savedPiper.blueprint.manifest.purpose, 'Helps triage pull requests and review docs.')
  assert.equal(parseBotManifest(savedPiper.blueprint.manifest).ok, true)

  // 2) Restore onto a second machine where Orca initialized SOUL.md from that purpose or default placeholder -> zero SOUL.md conflict!
  for (const secondMachineSoul of [
    '',
    '# Piper\n\nDescribe Piper here.\n',
    '# Piper\n\nHelps triage pull requests and review docs.\n',
    'Helps triage pull requests and review docs.\n'
  ]) {
    const restoreRes = await createPlan(
      baseInput({
        request: { kind: 'restore', projectSlugs: [], botSlugs: ['piper'] },
        remoteConfig: savePrivate.effects.nextPrivateConfig!,
        orcaBots: [{ ...piperBot, id: 'bot-piper-mac2' }],
        localBotFiles: {
          'bot-piper-mac2': {
            soul: secondMachineSoul,
            skills: [],
            memory: { index: null, files: [] }
          }
        },
        baseBotFiles: {}
      })
    )
    assert.equal(
      restoreRes.plan.conflicts.length,
      0,
      `expected clean restore for initial SOUL ${JSON.stringify(secondMachineSoul)}`
    )
    assert.equal(restoreRes.effects.botUpdates[0]!.filesToWrite?.soul, piperSoul)
  }

  // 2b) Repeat restore on the second machine with updated LocalState + baseBotManifests is strictly idempotent (0 actions).
  const repeatRestore = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['piper'] },
      remoteConfig: savePrivate.effects.nextPrivateConfig!,
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: COMMIT_A,
        lastSyncedAt: 2000,
        projects: [],
        bots: [
          {
            slug: 'piper',
            orcaBotId: 'bot-piper-mac2',
            syncedDigest: await botFilesDigest(piperFiles)
          }
        ]
      },
      orcaBots: [{ ...piperBot, id: 'bot-piper-mac2' }],
      localBotFiles: { 'bot-piper-mac2': piperFiles },
      baseBotFiles: { piper: piperFiles },
      baseBotManifests: { piper: savedPiper.blueprint.manifest }
    })
  )
  assert.equal(repeatRestore.plan.conflicts.length, 0)
  assert.equal(repeatRestore.plan.actions.length, 0)
  assert.equal(repeatRestore.effects.botUpdates.length, 0)

  // 3) Publishing a shared bot blueprint with purpose: null uses plain-English "bot blueprint" wording and falls back to "Help with Piper." when SOUL.md is a placeholder.
  const saveWorkspace = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-piper',
            slug: 'piper',
            source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/piper' },
            manifest: {
              schemaVersion: SCHEMA_VERSION,
              slug: 'piper',
              name: 'Piper',
              purpose: null,
              agent: 'claude',
              model: null,
              effort: null,
              codeWork: null,
              questions: null,
              tools: []
            }
          }
        ]
      },
      orcaBots: [piperBot],
      localBotFiles: {
        'bot-piper': {
          soul: '# Piper\n\nDescribe Piper here.\n',
          skills: [],
          memory: { index: null, files: [] }
        }
      },
      workspaceSources: {
        piper: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: null,
          shortId: 'abc123'
        }
      }
    })
  )
  assert.equal(saveWorkspace.plan.conflicts.length, 0)
  assert.equal(
    saveWorkspace.effects.workspaceBlueprints[0]!.blueprint.manifest.purpose,
    'Help with Piper.'
  )
  const publishAction = saveWorkspace.plan.actions.find(
    (a) => a.kind === 'publish-workspace-blueprint'
  )!
  assert.match(publishAction.summary, /Publish bot blueprint for "piper"/)

  // 4) Updating an existing saved bot with purpose: null preserves its existing saved purpose.
  const preservePurpose = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-fern',
            slug: 'fern',
            source: { kind: 'private' },
            manifest: { ...fernManifest(), purpose: null }
          }
        ]
      },
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: COMMIT_A,
        lastSyncedAt: 1000,
        projects: [],
        bots: [{ slug: 'fern', orcaBotId: 'bot-fern', syncedDigest: null }]
      },
      orcaBots: [
        { id: 'bot-fern', name: 'Fern', agent: 'claude', paused: false, choices: null }
      ],
      localBotFiles: {
        'bot-fern': {
          soul: '# Fern\n\nCompletely different SOUL line.\n',
          skills: fernBlueprint().skills,
          memory: samplePrivateConfig().bots[0]!.memory
        }
      },
      baseBotFiles: {
        fern: {
          soul: fernBlueprint().soul,
          skills: fernBlueprint().skills,
          memory: samplePrivateConfig().bots[0]!.memory
        }
      }
    })
  )
  assert.equal(preservePurpose.plan.conflicts.length, 0)
  const preservedFern = preservePurpose.effects.nextPrivateConfig!.bots.find(
    (b) => b.binding.slug === 'fern'
  )!
  assert.equal(preservedFern.blueprint!.manifest.purpose, 'Waters the imaginary plants.')
})

test('v0.2.0: visible backup folder plans update-backup-folder for not_created/behind on connect, save, and restore with distinct digests', async () => {
  const backupPath = '/home/alice/Backups/menagerie-private'
  const withBackupSettings: MenagerieSettings = {
    privateRepoUrl: 'https://github.com/acme/menagerie-private.git',
    backupParentDir: '/home/alice/Backups',
    orcaCliPath: null
  }

  for (const state of ['not_created', 'behind'] as const) {
    const expectedMode = state === 'behind' ? 'fast-forward' : 'clone'

    // Connected repo + connect request (panel "Set up backup folder" / "Update backup folder").
    const connectPlan = await createPlan(
      baseInput({
        request: { kind: 'connect' },
        settings: withBackupSettings,
        backupFolder: { path: backupPath, state, detail: '' }
      })
    )
    assert.equal(connectPlan.plan.conflicts.length, 0)
    assert.equal(connectPlan.plan.warnings.length, 0)
    const connectAction = connectPlan.plan.actions.find((a) => a.kind === 'update-backup-folder')
    assert.ok(connectAction, `expected update-backup-folder on connect for state=${state}`)
    assert.deepEqual(connectAction.paths, [backupPath])
    assert.equal(connectAction.needsUser, false)
    assert.deepEqual(connectPlan.effects.backupFolderUpdate, {
      path: backupPath,
      mode: expectedMode
    })

    const savePlan = await createPlan(
      baseInput({
        request: { kind: 'save', projects: [], bots: [] },
        settings: withBackupSettings,
        backupFolder: { path: backupPath, state, detail: '' }
      })
    )
    assert.equal(savePlan.plan.conflicts.length, 0)
    assert.equal(savePlan.plan.warnings.length, 0)
    const action = savePlan.plan.actions.find((a) => a.kind === 'update-backup-folder')
    assert.ok(action, `expected update-backup-folder on save for state=${state}`)
    assert.deepEqual(action.paths, [backupPath])
    assert.equal(action.needsUser, false)
    assert.deepEqual(savePlan.effects.backupFolderUpdate, {
      path: backupPath,
      mode: expectedMode
    })

    const restorePlan = await createPlan(
      baseInput({
        request: { kind: 'restore', projectSlugs: [], botSlugs: [] },
        settings: withBackupSettings,
        backupFolder: { path: backupPath, state, detail: '' }
      })
    )
    assert.equal(restorePlan.plan.conflicts.length, 0)
    const restoreAction = restorePlan.plan.actions.find((a) => a.kind === 'update-backup-folder')
    assert.ok(restoreAction, `expected update-backup-folder on restore for state=${state}`)
    assert.deepEqual(restoreAction.paths, [backupPath])
    assert.deepEqual(restorePlan.effects.backupFolderUpdate, {
      path: backupPath,
      mode: expectedMode
    })
  }

  // Connected connect plans produce strictly distinct digests across not_created, behind, dirty, and up_to_date.
  const connectNotCreated = await createPlan(
    baseInput({
      request: { kind: 'connect' },
      settings: withBackupSettings,
      backupFolder: { path: backupPath, state: 'not_created', detail: '' }
    })
  )
  const connectBehind = await createPlan(
    baseInput({
      request: { kind: 'connect' },
      settings: withBackupSettings,
      backupFolder: { path: backupPath, state: 'behind', detail: '' }
    })
  )
  const connectDirty = await createPlan(
    baseInput({
      request: { kind: 'connect' },
      settings: withBackupSettings,
      backupFolder: { path: backupPath, state: 'dirty', detail: '' }
    })
  )
  const connectUpToDate = await createPlan(
    baseInput({
      request: { kind: 'connect' },
      settings: withBackupSettings,
      backupFolder: { path: backupPath, state: 'up_to_date', detail: '' }
    })
  )
  assert.equal(connectDirty.plan.conflicts.length, 0)
  assert.equal(connectDirty.plan.actions.length, 0)
  assert.equal(connectDirty.effects.backupFolderUpdate, null)
  assert.equal(connectDirty.plan.warnings.length, 1)
  assert.match(connectDirty.plan.warnings[0]!, /git commit.*git push/)
  assert.equal(connectUpToDate.plan.actions.length, 0)
  assert.equal(connectUpToDate.effects.backupFolderUpdate, null)
  assert.equal(
    new Set([
      connectNotCreated.digest,
      connectBehind.digest,
      connectDirty.digest,
      connectUpToDate.digest
    ]).size,
    4
  )

  // Approval digest changes when backup folder path or state changes on restore.
  const planNotCreated = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: [] },
      settings: withBackupSettings,
      backupFolder: { path: backupPath, state: 'not_created', detail: '' }
    })
  )
  const planBehind = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: [] },
      settings: withBackupSettings,
      backupFolder: { path: backupPath, state: 'behind', detail: '' }
    })
  )
  const planOtherPath = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: [] },
      settings: withBackupSettings,
      backupFolder: { path: '/home/alice/Backups/other-name', state: 'not_created', detail: '' }
    })
  )
  assert.notEqual(planNotCreated.digest, planBehind.digest)
  assert.notEqual(planNotCreated.digest, planOtherPath.digest)

  // Up-to-date on restore (or no-op save) emits zero actions; save with new commits fast-forwards
  // an up_to_date visible backup folder; disabled backupParentDir ignores backupFolder.
  const upToDateRestore = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: [] },
      settings: withBackupSettings,
      backupFolder: { path: backupPath, state: 'up_to_date', detail: '' }
    })
  )
  assert.equal(upToDateRestore.plan.actions.length, 0)
  assert.equal(upToDateRestore.effects.backupFolderUpdate, null)

  const upToDateNoopSave = await createPlan(
    baseInput({
      request: { kind: 'save', projects: [], bots: [] },
      settings: withBackupSettings,
      backupFolder: { path: backupPath, state: 'up_to_date', detail: '' }
    })
  )
  assert.equal(upToDateNoopSave.plan.actions.length, 0)
  assert.equal(upToDateNoopSave.effects.backupFolderUpdate, null)

  const upToDateChangingSave = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [{ orcaRepoId: 'repo-mg', slug: 'moon-garden' }],
        bots: []
      },
      settings: withBackupSettings,
      orcaRepos: [
        {
          id: 'repo-mg',
          name: 'Moon Garden',
          path: '/home/alice/src/moon-garden',
          kind: 'git',
          remoteUrl: 'https://github.com/acme/moon-garden.git'
        }
      ],
      backupFolder: { path: backupPath, state: 'up_to_date', detail: '' }
    })
  )
  assert.equal(upToDateChangingSave.plan.conflicts.length, 0)
  assert.deepEqual(
    upToDateChangingSave.plan.actions.map((a) => a.kind),
    ['write-config', 'commit-and-push', 'update-backup-folder']
  )
  assert.deepEqual(upToDateChangingSave.effects.backupFolderUpdate, {
    path: backupPath,
    mode: 'fast-forward'
  })

  const disabledBackup = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: [] },
      backupFolder: { path: backupPath, state: 'not_created', detail: '' }
    })
  )
  assert.equal(disabledBackup.plan.actions.length, 0)
  assert.equal(disabledBackup.effects.backupFolderUpdate, null)
})

test('v0.2.0: visible backup folder emits non-blocking warnings for dirty/diverged/conflict on connect, save, and restore', async () => {
  const backupPath = '/home/alice/Backups/menagerie-private'
  const withBackupSettings: MenagerieSettings = {
    privateRepoUrl: 'https://github.com/acme/menagerie-private.git',
    backupParentDir: '/home/alice/Backups',
    orcaCliPath: null
  }

  for (const state of ['dirty', 'diverged', 'conflict'] as const) {
    const savePlan = await createPlan(
      baseInput({
        request: { kind: 'save', projects: [], bots: [] },
        settings: withBackupSettings,
        backupFolder: { path: backupPath, state, detail: '' }
      })
    )
    assert.equal(savePlan.plan.conflicts.length, 0, `save should not be blocked for ${state}`)
    assert.equal(
      savePlan.plan.actions.some((a) => a.kind === 'update-backup-folder'),
      false,
      `should not emit update-backup-folder for ${state}`
    )
    assert.equal(savePlan.effects.backupFolderUpdate, null)
    assert.equal(savePlan.plan.warnings.length, 1)
    assert.match(savePlan.plan.warnings[0]!, /left untouched/)
    if (state === 'dirty' || state === 'diverged') {
      assert.match(savePlan.plan.warnings[0]!, /git commit.*git push/)
    }

    const restorePlan = await createPlan(
      baseInput({
        request: { kind: 'restore', projectSlugs: [], botSlugs: [] },
        settings: withBackupSettings,
        backupFolder: { path: backupPath, state, detail: `Custom detail for ${state}` }
      })
    )
    assert.equal(restorePlan.plan.conflicts.length, 0, `restore should not be blocked for ${state}`)
    assert.equal(restorePlan.effects.backupFolderUpdate, null)
    assert.deepEqual(restorePlan.plan.warnings, [`Custom detail for ${state}`])

    const connectPlan = await createPlan(
      baseInput({
        request: { kind: 'connect' },
        settings: withBackupSettings,
        backupFolder: { path: backupPath, state, detail: `Connect detail for ${state}` }
      })
    )
    assert.equal(connectPlan.plan.conflicts.length, 0, `connect should not be blocked for ${state}`)
    assert.equal(connectPlan.effects.backupFolderUpdate, null)
    assert.deepEqual(connectPlan.plan.warnings, [`Connect detail for ${state}`])
  }
})

test('v0.2.0: import-blueprint works with privateRepoUrl: null, validates matching repo/ref/slug, surfaces files/MCP tools/local-memory note, and never imports memory', async () => {
  const sharedBp: BotBlueprint = {
    manifest: ottoManifest({
      model: 'gpt-5-codex',
      effort: 'high',
      codeWork: 'workers',
      questions: 'needs-you',
      tools: [
        { kind: 'command', name: 'teapot-lint', command: 'npx -y @acme/teapot-lint' },
        { kind: 'url', name: 'docs-mcp', url: 'https://mcp.example.com/docs' }
      ]
    }),
    soul: '# Otto\n\nReviews teapot PRs carefully.\n',
    skills: ottoBlueprint().skills
  }

  const noPrivateRepoSettings: MenagerieSettings = {
    privateRepoUrl: null,
    backupParentDir: null,
    orcaCliPath: null
  }

  // 1) Missing local bot -> succeeds with privateRepoUrl: null and canonicalized SSH/HTTPS URL match.
  const offerImport = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto'
      },
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      orcaBots: [],
      projectBlueprint: {
        repoUrl: 'git@github.com:ACME/Teapot',
        baseRef: 'main',
        botSlug: 'otto',
        revision: COMMIT_WS,
        blueprint: sharedBp
      }
    })
  )
  assert.equal(offerImport.plan.conflicts.length, 0)
  assert.equal(offerImport.plan.baseCommit, null)
  assert.equal(offerImport.plan.actions.length, 1)
  assert.equal(offerImport.plan.actions[0]!.kind, 'offer-bot')
  assert.equal(offerImport.plan.actions[0]!.needsUser, true)
  assert.equal(offerImport.effects.botOffers[0]!.hasMemory, false)
  assert.equal(offerImport.effects.botOffers[0]!.skillCount, 1)
  assert.equal(offerImport.digest, await planDigest(offerImport.plan))

  // Warnings clearly list files, MCP tool command/URL, and local-memory guarantee.
  const joinedWarnings = offerImport.plan.warnings.join('\n')
  assert.match(joinedWarnings, /bot\.json/)
  assert.match(joinedWarnings, /SOUL\.md/)
  assert.match(joinedWarnings, /skills\/review\/SKILL\.md/)
  assert.match(joinedWarnings, /teapot-lint \(command: npx -y @acme\/teapot-lint\)/)
  assert.match(joinedWarnings, /docs-mcp \(url: https:\/\/mcp\.example\.com\/docs\)/)
  assert.match(joinedWarnings, /MEMORY\.md.*stays local/i)

  // 2) Existing local bot with initial SOUL.md and existing local memory -> updates files/settings/tools while leaving memory completely untouched!
  const existingOtto: OrcaBot = {
    id: 'bot-otto-local',
    name: 'Otto',
    agent: 'codex',
    paused: false,
    choices: null
  }
  const existingLocalFiles: LocalBotFiles = {
    soul: '# Otto\n\nDescribe Otto here.\n',
    skills: [],
    memory: {
      index: '- Private local laptop note\n',
      files: [
        {
          path: 'memory/local.md',
          encoding: 'utf8',
          content: 'Never overwrite or delete this.\n',
          executable: false
        }
      ]
    }
  }
  const existingImport = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto'
      },
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      orcaBots: [existingOtto],
      localBotFiles: { 'bot-otto-local': existingLocalFiles },
      localBotTools: { 'bot-otto-local': ['docs-mcp'] },
      projectBlueprint: {
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto',
        revision: COMMIT_WS,
        blueprint: sharedBp
      }
    })
  )
  assert.equal(existingImport.plan.conflicts.length, 0)
  assert.deepEqual(
    existingImport.plan.actions.map((a) => [a.kind, a.id, a.needsUser]),
    [
      ['configure-bot', 'configure-bot:otto', false],
      ['configure-bot', 'work-choices:otto', true],
      ['add-bot-tool', 'add-bot-tool:otto:teapot-lint', false],
      ['write-bot-files', 'write-bot-files:otto', false]
    ]
  )
  const importAddToolAction = existingImport.plan.actions.find((a) => a.kind === 'add-bot-tool')!
  assert.match(importAddToolAction.summary, /teapot-lint/)
  assert.match(importAddToolAction.summary, /command: npx -y @acme\/teapot-lint/)
  const update = existingImport.effects.botUpdates[0]!
  assert.equal(update.expectedLocalDigest, await digestOf(existingLocalFiles))
  assert.deepEqual(update.forgetFacts, [])
  assert.equal(update.filesToWrite?.memory, null)
  assert.equal(update.filesToWrite?.soul, sharedBp.soul)
  assert.deepEqual(update.filesToWrite?.skills, sharedBp.skills)
  assert.deepEqual(update.changedLocalPaths, ['SOUL.md', 'skills/review/SKILL.md'])

  // 2b) Digest changes when revision or tool command changes, and repeat import once synced is 0 actions.
  const differentRevImport = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto'
      },
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      orcaBots: [existingOtto],
      localBotFiles: { 'bot-otto-local': existingLocalFiles },
      localBotTools: { 'bot-otto-local': ['docs-mcp'] },
      projectBlueprint: {
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto',
        revision: COMMIT_B,
        blueprint: sharedBp
      }
    })
  )
  assert.notEqual(differentRevImport.digest, existingImport.digest)

  const syncedLocalFiles: LocalBotFiles = {
    soul: sharedBp.soul,
    skills: sharedBp.skills,
    memory: existingLocalFiles.memory
  }
  const idempotentImport = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto'
      },
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: samplePrivateConfig(),
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: null,
        lastSyncedAt: null,
        projects: [],
        bots: [{ slug: 'otto', orcaBotId: 'bot-otto-local', syncedDigest: null }]
      },
      orcaBots: [existingOtto],
      localBotFiles: { 'bot-otto-local': syncedLocalFiles },
      localBotTools: { 'bot-otto-local': ['docs-mcp', 'teapot-lint'] },
      baseBotFiles: { otto: syncedLocalFiles },
      baseBotManifests: { otto: sharedBp.manifest },
      projectBlueprint: {
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto',
        revision: COMMIT_WS,
        blueprint: sharedBp
      }
    })
  )
  assert.equal(idempotentImport.plan.conflicts.length, 0)
  assert.equal(idempotentImport.plan.actions.length, 0)
  assert.equal(idempotentImport.effects.botUpdates.length, 0)

  // 2c) Unrelated private bot with the same slug is NEVER hijacked by import-blueprint!
  const privateBotSameSlugDifferentName: OrcaBot = {
    id: 'bot-private-fern',
    name: 'My Private Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const externalFernBp: BotBlueprint = {
    manifest: fernManifest({ name: 'Project Fern' }),
    soul: '# Project Fern\n\nShared repo bot.\n',
    skills: []
  }
  const noHijackDifferentName = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/other/repo.git',
        baseRef: 'main',
        botSlug: 'fern'
      },
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: COMMIT_A,
        lastSyncedAt: 1000,
        projects: [],
        bots: [{ slug: 'fern', orcaBotId: 'bot-private-fern', syncedDigest: null }]
      },
      orcaBots: [privateBotSameSlugDifferentName],
      localBotFiles: {
        'bot-private-fern': {
          soul: 'My private fern instructions.\n',
          skills: [],
          memory: { index: '- Private fact\n', files: [] }
        }
      },
      baseBotFiles: {
        fern: {
          soul: 'My private fern instructions.\n',
          skills: [],
          memory: { index: '- Private fact\n', files: [] }
        }
      },
      projectBlueprint: {
        repoUrl: 'https://github.com/other/repo.git',
        baseRef: 'main',
        botSlug: 'fern',
        revision: COMMIT_WS,
        blueprint: externalFernBp
      }
    })
  )
  assert.equal(noHijackDifferentName.plan.conflicts.length, 0)
  assert.equal(noHijackDifferentName.effects.botUpdates.length, 0)
  assert.deepEqual(
    noHijackDifferentName.plan.actions.map((a) => a.kind),
    ['offer-bot']
  )
  assert.equal(noHijackDifferentName.effects.botOffers[0]!.name, 'Project Fern')

  // Even if the local private bot also shares the same name ("Fern"), its private merge base
  // is NOT reused to silently overwrite its SOUL.md — a both_added conflict is raised instead!
  const privateBotSameName: OrcaBot = {
    id: 'bot-private-fern',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const privateFernLocalFiles: LocalBotFiles = {
    soul: 'My private fern instructions.\n',
    skills: [],
    memory: { index: '- Private fact\n', files: [] }
  }
  const noBaseHijackSameName = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/other/repo.git',
        baseRef: 'main',
        botSlug: 'fern'
      },
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: COMMIT_A,
        lastSyncedAt: 1000,
        projects: [],
        bots: [{ slug: 'fern', orcaBotId: 'bot-private-fern', syncedDigest: null }]
      },
      orcaBots: [privateBotSameName],
      localBotFiles: { 'bot-private-fern': privateFernLocalFiles },
      baseBotFiles: { fern: privateFernLocalFiles },
      baseBotManifests: { fern: fernManifest() },
      projectBlueprint: {
        repoUrl: 'https://github.com/other/repo.git',
        baseRef: 'main',
        botSlug: 'fern',
        revision: COMMIT_WS,
        blueprint: {
          ...externalFernBp,
          manifest: fernManifest({ name: 'Fern' })
        }
      }
    })
  )
  assert.ok(
    noBaseHijackSameName.plan.conflicts.some(
      (c) => c.path === 'bots/fern/SOUL.md' && /both_added/.test(c.message)
    )
  )
  assert.equal(
    noBaseHijackSameName.plan.actions.some((a) => a.kind === 'write-bot-files'),
    false
  )
  const urlToolAction = noBaseHijackSameName.plan.actions.find(
    (a) => a.id === 'add-bot-tool:fern:almanac'
  )!
  assert.match(urlToolAction.summary, /url: https:\/\/mcp\.example\.com\/almanac/)
  const cmdToolAction = noBaseHijackSameName.plan.actions.find(
    (a) => a.id === 'add-bot-tool:fern:watering-can'
  )!
  assert.match(cmdToolAction.summary, /command: npx -y @example\/watering-can/)

  // When remoteConfig is null (no positive source provenance), an existing local Fern with
  // localState.bots.fern and baseBotFiles.fern MUST NOT reuse that unverified base to
  // silently overwrite SOUL.md — it must raise a both_added conflict instead!
  const noBaseHijackWhenRemoteConfigNull = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/other/repo.git',
        baseRef: 'main',
        botSlug: 'fern'
      },
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: COMMIT_A,
        lastSyncedAt: 1000,
        projects: [],
        bots: [{ slug: 'fern', orcaBotId: 'bot-private-fern', syncedDigest: null }]
      },
      orcaBots: [privateBotSameName],
      localBotFiles: { 'bot-private-fern': privateFernLocalFiles },
      baseBotFiles: { fern: privateFernLocalFiles },
      baseBotManifests: { fern: fernManifest() },
      projectBlueprint: {
        repoUrl: 'https://github.com/other/repo.git',
        baseRef: 'main',
        botSlug: 'fern',
        revision: COMMIT_WS,
        blueprint: {
          ...externalFernBp,
          manifest: fernManifest({ name: 'Fern' })
        }
      }
    })
  )
  assert.ok(
    noBaseHijackWhenRemoteConfigNull.plan.conflicts.some(
      (c) => c.path === 'bots/fern/SOUL.md' && /both_added/.test(c.message)
    )
  )
  assert.equal(
    noBaseHijackWhenRemoteConfigNull.plan.actions.some((a) => a.kind === 'write-bot-files'),
    false
  )

  // 3) Existing local bot with real local SOUL.md edits -> raises conflict and blocks write-bot-files!
  const conflictImport = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto'
      },
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      orcaBots: [existingOtto],
      localBotFiles: {
        'bot-otto-local': {
          ...existingLocalFiles,
          soul: '# Otto\n\nMy custom local prompt instructions.\n'
        }
      },
      projectBlueprint: {
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto',
        revision: COMMIT_WS,
        blueprint: sharedBp
      }
    })
  )
  assert.equal(conflictImport.plan.conflicts.length, 1)
  assert.equal(conflictImport.plan.conflicts[0]!.path, 'bots/otto/SOUL.md')
  assert.equal(
    conflictImport.plan.actions.some((a) => a.kind === 'write-bot-files'),
    false
  )

  // 4) Rejects missing or mismatched projectBlueprint with MenagerieError('invalid_input').
  for (const badProjectBlueprint of [
    null,
    {
      repoUrl: 'https://github.com/other/teapot.git',
      baseRef: 'main',
      botSlug: 'otto',
      blueprint: sharedBp
    },
    {
      repoUrl: 'https://github.com/acme/teapot.git',
      baseRef: 'develop',
      botSlug: 'otto',
      blueprint: sharedBp
    },
    {
      repoUrl: 'https://github.com/acme/teapot.git',
      baseRef: 'main',
      botSlug: 'fern',
      blueprint: sharedBp
    },
    {
      repoUrl: 'https://github.com/acme/teapot.git',
      baseRef: 'main',
      botSlug: 'otto',
      blueprint: {
        ...sharedBp,
        skills: [
          {
            path: 'skills/MEMORY.md',
            encoding: 'utf8' as const,
            content: 'sneaky memory',
            executable: false
          }
        ]
      }
    }
  ]) {
    await assert.rejects(
      () =>
        createPlan(
          baseInput({
            request: {
              kind: 'import-blueprint',
              repoUrl: 'https://github.com/acme/teapot.git',
              baseRef: 'main',
              botSlug: 'otto'
            },
            settings: noPrivateRepoSettings,
            repoStatus: null,
            remoteConfig: null,
            projectBlueprint: badProjectBlueprint
          })
        ),
      (err: unknown) => err instanceof MenagerieError && err.code === 'invalid_input'
    )
  }
})

test('v0.2.1: standalone publish-blueprint works with privateRepoUrl: null and resolves optional purpose, excludes memory, guards unrelated bots, and binds revision + files into digest', async () => {
  const noPrivateRepoSettings: MenagerieSettings = {
    privateRepoUrl: null,
    backupParentDir: null,
    orcaCliPath: null
  }
  const localFern: OrcaBot = {
    id: 'bot-fern-1',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const localFiles: LocalBotFiles = {
    soul: '# Fern\n\nWaters the greenhouse plants.\n',
    skills: [
      {
        path: 'skills/watering/SKILL.md',
        encoding: 'utf8',
        content: 'Water in the morning.\n',
        executable: false
      }
    ],
    memory: {
      index: '- Secret private fact\n',
      files: [
        {
          path: 'memory/diary.md',
          encoding: 'utf8',
          content: 'Private notes.\n',
          executable: false
        }
      ]
    }
  }
  const basePublishRequest = {
    kind: 'publish-blueprint' as const,
    projectRepoUrl: 'https://github.com/acme/teapot.git',
    baseRef: 'main',
    botSlug: 'fern',
    bot: {
      orcaBotId: 'bot-fern-1',
      replaceSettings: false,
      manifest: {
        ...fernManifest(),
        purpose: null
      }
    }
  }

  // 1) First publish with no privateRepoUrl / no projectsRoot -> plans ONLY publish-workspace-blueprint,
  //    resolves purpose from SOUL.md, excludes memory, and binds workspaceBaseRevision + raw files into digest.
  const first = await createPlan(
    baseInput({
      request: basePublishRequest,
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      orcaBots: [localFern],
      localBotFiles: { 'bot-fern-1': localFiles },
      workspaceSources: {
        fern: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: null,
          shortId: 'pub12345'
        }
      }
    })
  )
  assert.deepEqual(first.plan.conflicts, [])
  assert.equal(first.plan.baseCommit, null)
  assert.deepEqual(
    first.plan.actions.map((a) => a.kind),
    ['publish-workspace-blueprint']
  )
  assert.equal(first.effects.nextPrivateConfig, null)
  assert.equal(first.plan.workspacePublications.length, 1)
  assert.equal(first.plan.workspacePublications[0]!.branch, 'menagerie/fern-pub12345')
  assert.equal(first.plan.workspacePublications[0]!.workspaceBaseRevision, COMMIT_WS)
  assert.equal(first.effects.workspaceBlueprints.length, 1)
  assert.equal(
    first.effects.workspaceBlueprints[0]!.blueprint.manifest.purpose,
    'Waters the greenhouse plants.'
  )
  assert.equal(
    JSON.stringify(first.effects.workspaceBlueprints[0]!.blueprint).includes('Secret private fact'),
    false
  )
  assert.ok(first.plan.warnings.some((w) => /MEMORY\.md/.test(w)))

  // Digest changes when workspaceBaseRevision moves or local bot files change.
  const movedBase = await createPlan(
    baseInput({
      request: basePublishRequest,
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      orcaBots: [localFern],
      localBotFiles: { 'bot-fern-1': localFiles },
      workspaceSources: {
        fern: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_B,
          blueprint: null,
          shortId: 'pub12345'
        }
      }
    })
  )
  assert.notEqual(movedBase.digest, first.digest)

  const editedLocal = await createPlan(
    baseInput({
      request: basePublishRequest,
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      orcaBots: [localFern],
      localBotFiles: {
        'bot-fern-1': { ...localFiles, soul: '# Fern\n\nWaters orchids.\n' }
      },
      workspaceSources: {
        fern: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: null,
          shortId: 'pub12345'
        }
      }
    })
  )
  assert.notEqual(editedLocal.digest, first.digest)

  // 2) Existing blueprint in project repo belonging to an UNRELATED bot (different display name) -> blocked!
  const unrelatedBot: OrcaBot = {
    id: 'bot-sage-1',
    name: 'Sage',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const unrelatedBlocked = await createPlan(
    baseInput({
      request: {
        ...basePublishRequest,
        bot: {
          orcaBotId: 'bot-sage-1',
          replaceSettings: false,
          manifest: { ...fernManifest({ name: 'Sage' }), purpose: null }
        }
      },
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      orcaBots: [unrelatedBot],
      localBotFiles: { 'bot-sage-1': localFiles },
      workspaceSources: {
        fern: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: fernBlueprint(),
          shortId: 'pub12345'
        }
      }
    })
  )
  assert.equal(unrelatedBlocked.plan.actions.length, 0)
  assert.equal(unrelatedBlocked.plan.conflicts.length, 1)
  assert.match(unrelatedBlocked.plan.conflicts[0]!.message, /Fern.*Sage/)

  // 3) Existing blueprint for same bot with verified base -> warns about existing blueprint and 3-way merges cleanly,
  //    reusing existing blueprint's purpose when draft purpose is null.
  const existingBp = fernBlueprint('Old soul.\n')
  const updatedLocalFiles: LocalBotFiles = {
    ...localFiles,
    soul: 'New soul.\n',
    skills: existingBp.skills
  }
  const updateSameBot = await createPlan(
    baseInput({
      request: basePublishRequest,
      settings: noPrivateRepoSettings,
      repoStatus: null,
      remoteConfig: null,
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: null,
        lastSyncedAt: null,
        projects: [],
        bots: [{ slug: 'fern', orcaBotId: 'bot-fern-1', syncedDigest: null }]
      },
      importBaseProvenance: {
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'fern'
      },
      baseBotFiles: {
        fern: { soul: existingBp.soul, skills: existingBp.skills, memory: { index: null, files: [] } }
      },
      orcaBots: [localFern],
      localBotFiles: { 'bot-fern-1': updatedLocalFiles },
      workspaceSources: {
        fern: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: existingBp,
          shortId: 'pub99999'
        }
      }
    })
  )
  assert.deepEqual(updateSameBot.plan.conflicts, [])
  assert.equal(updateSameBot.plan.actions.length, 1)
  assert.ok(updateSameBot.plan.warnings.some((w) => /already exists/.test(w)))
  assert.equal(
    updateSameBot.effects.workspaceBlueprints[0]!.blueprint.manifest.purpose,
    existingBp.manifest.purpose
  )
  assert.equal(updateSameBot.effects.workspaceBlueprints[0]!.blueprint.soul, 'New soul.\n')
})

test('v0.2.1: publishing keeps the settings a remote blueprint already has unless replaceSettings is true', async () => {
  const local: OrcaBot = { id: 'bot-fern-1', name: 'Fern', agent: 'codex', paused: false, choices: null }
  const remote = fernBlueprint()
  // What the panel sends when the local checkout does not show that the branch already has Fern.
  const defaults = { ...fernManifest({ agent: 'codex', model: null, effort: null, codeWork: null, questions: null, tools: [] }), purpose: null }
  const publish = async (replaceSettings: boolean, manifest: BotManifestDraft | null, blueprint: BotBlueprint | null = remote) => {
    const result = await createPlan(
      baseInput({
        request: {
          kind: 'publish-blueprint', projectRepoUrl: 'https://github.com/acme/teapot.git', baseRef: 'main',
          botSlug: 'fern', bot: { orcaBotId: local.id, manifest, replaceSettings }
        },
        repoStatus: null,
        remoteConfig: null,
        orcaBots: [local],
        localBotFiles: {
          [local.id]: { soul: remote.soul, memory: { index: null, files: [] },
            skills: [...remote.skills, { path: 'skills/new/SKILL.md', encoding: 'utf8', content: 'New.\n', executable: false }] }
        },
        workspaceSources: {
          fern: { baseRef: 'main', workspaceBaseRevision: COMMIT_WS, blueprint, shortId: 'pub12345' }
        }
      })
    )
    assert.deepEqual(result.plan.conflicts, [])
    return { plan: result.plan, manifest: result.effects.workspaceBlueprints[0]!.blueprint.manifest }
  }

  const kept = await publish(false, defaults)
  assert.deepEqual(kept.manifest, remote.manifest)
  assert.ok(kept.plan.warnings.some((w) => /already exists.*stay the same/.test(w)))
  assert.deepEqual((await publish(false, null)).manifest, remote.manifest)
  assert.deepEqual((await publish(true, null)).manifest, remote.manifest)

  const retitled = await publish(false, { ...defaults, purpose: 'Tends the orchids.' })
  assert.deepEqual(retitled.manifest, { ...remote.manifest, purpose: 'Tends the orchids.' })

  const replaced = await publish(true, defaults)
  assert.deepEqual(replaced.manifest, { ...defaults, purpose: remote.manifest.purpose })
  assert.ok(replaced.plan.warnings.some((w) => /already exists.*will be replaced/.test(w)))

  // A branch without the blueprint still gets the settings from the request.
  const created = await publish(false, defaults, null)
  assert.equal(created.manifest.agent, 'codex')
  assert.deepEqual(created.manifest.tools, [])
})

test('v0.2.1: save slug collision guard blocks unrelated bots (even with identical SOUL.md or destination switch) while preserving same-bot and B2 recreated same-name updates', async () => {
  const existingSoul = 'Waters the imaginary plants.\n'
  const identicalFiles: LocalBotFiles = {
    soul: existingSoul,
    skills: fernBlueprint().skills,
    memory: { index: null, files: [] }
  }
  const sageBot: OrcaBot = {
    id: 'bot-sage',
    name: 'Sage',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const fernBot: OrcaBot = {
    id: 'bot-fern-live',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }

  // 1) Unrelated bot ("Sage") claiming taken private slug "fern" even with identical SOUL.md -> BLOCKED!
  const privateCollision = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-sage',
            slug: 'fern',
            source: { kind: 'private' },
            manifest: { ...fernManifest({ name: 'Sage' }), purpose: null }
          }
        ]
      },
      orcaBots: [sageBot],
      localBotFiles: { 'bot-sage': identicalFiles }
    })
  )
  assert.equal(privateCollision.plan.actions.length, 0)
  assert.equal(privateCollision.plan.conflicts.length, 1)
  assert.match(privateCollision.plan.conflicts[0]!.message, /Slug "fern".*"Fern".*"Sage"/)

  // 2) Unrelated bot switching private -> workspace on taken slug "fern" -> BLOCKED!
  const switchToWorkspaceCollision = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-sage',
            slug: 'fern',
            source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/fern' },
            manifest: { ...fernManifest({ name: 'Sage' }), purpose: null }
          }
        ]
      },
      orcaBots: [sageBot],
      localBotFiles: { 'bot-sage': identicalFiles },
      workspaceSources: {
        fern: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: null,
          shortId: 'abcd1234'
        }
      }
    })
  )
  assert.equal(switchToWorkspaceCollision.plan.actions.length, 0)
  assert.equal(switchToWorkspaceCollision.plan.conflicts.length, 1)
  assert.match(switchToWorkspaceCollision.plan.conflicts[0]!.message, /Slug "fern".*"Fern".*"Sage"/)

  // 3) Unrelated bot switching workspace -> private on taken workspace slug "otto" -> BLOCKED!
  const switchToPrivateCollision = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-sage',
            slug: 'otto',
            source: { kind: 'private' },
            manifest: { ...ottoManifest({ name: 'Sage' }), purpose: null }
          }
        ]
      },
      orcaBots: [sageBot],
      localBotFiles: { 'bot-sage': identicalFiles },
      workspaceSources: {
        otto: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: ottoBlueprint(),
          shortId: 'abcd1234'
        }
      }
    })
  )
  assert.equal(switchToPrivateCollision.plan.actions.length, 0)
  assert.equal(switchToPrivateCollision.plan.conflicts.length, 1)
  assert.match(switchToPrivateCollision.plan.conflicts[0]!.message, /Slug "otto".*"Otto".*"Sage"/)

  // 4) Second live bot ALSO named "Fern" while original bot-fern-live is still alive in localState -> BLOCKED!
  const secondLiveFern: OrcaBot = {
    id: 'bot-fern-duplicate',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const duplicateLiveBot = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-fern-duplicate',
            slug: 'fern',
            source: { kind: 'private' },
            manifest: null
          }
        ]
      },
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: COMMIT_A,
        lastSyncedAt: 1000,
        projects: [],
        bots: [{ slug: 'fern', orcaBotId: 'bot-fern-live', syncedDigest: null }]
      },
      orcaBots: [fernBot, secondLiveFern],
      localBotFiles: { 'bot-fern-duplicate': identicalFiles }
    })
  )
  assert.equal(duplicateLiveBot.plan.actions.length, 0)
  assert.equal(duplicateLiveBot.plan.conflicts.length, 1)
  assert.match(duplicateLiveBot.plan.conflicts[0]!.message, /Slug "fern"/)

  // 5) Legitimate same-bot update (matching localState.orcaBotId, even if renamed) -> SUCCEEDS!
  const renamedSameBot: OrcaBot = { ...fernBot, name: 'Fern v2' }
  const sameBotUpdate = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-fern-live',
            slug: 'fern',
            source: { kind: 'private' },
            manifest: { ...fernManifest({ name: 'Fern v2' }), purpose: null }
          }
        ]
      },
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: COMMIT_A,
        lastSyncedAt: 1000,
        projects: [],
        bots: [{ slug: 'fern', orcaBotId: 'bot-fern-live', syncedDigest: null }]
      },
      baseBotFiles: { fern: identicalFiles },
      orcaBots: [renamedSameBot],
      localBotFiles: { 'bot-fern-live': { ...identicalFiles, soul: 'Updated.\n' } }
    })
  )
  assert.deepEqual(sameBotUpdate.plan.conflicts, [])
  assert.ok(sameBotUpdate.plan.actions.some((a) => a.kind === 'write-config'))

  // 6) B2 recreated same-name bot (old orcaBotId no longer exists in orcaBots, case-insensitive name match) -> SUCCEEDS!
  const recreatedFern: OrcaBot = {
    id: 'bot-fern-new',
    name: 'fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const recreatedUpdate = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-fern-new',
            slug: 'fern',
            source: { kind: 'private' },
            manifest: null
          }
        ]
      },
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: COMMIT_A,
        lastSyncedAt: 1000,
        projects: [],
        bots: [{ slug: 'fern', orcaBotId: 'bot-fern-deleted', syncedDigest: null }]
      },
      orcaBots: [recreatedFern],
      localBotFiles: { 'bot-fern-new': identicalFiles }
    })
  )
  assert.deepEqual(recreatedUpdate.plan.conflicts, [])
})

test('v0.2.1: restore blocks duplicate display-name saved bots and ambiguous multiple local bots', async () => {
  const duplicateSavedConfig = samplePrivateConfig({
    bots: [
      {
        binding: { schemaVersion: SCHEMA_VERSION, slug: 'fern-a', source: { kind: 'private' } },
        blueprint: {
          ...fernBlueprint('Soul A.\n'),
          manifest: fernManifest({ slug: 'fern-a', name: 'Fern' })
        },
        memory: { index: null, files: [] }
      },
      {
        binding: { schemaVersion: SCHEMA_VERSION, slug: 'fern-b', source: { kind: 'private' } },
        blueprint: {
          ...fernBlueprint('Soul B.\n'),
          manifest: fernManifest({ slug: 'fern-b', name: 'fern' })
        },
        memory: { index: null, files: [] }
      }
    ]
  })
  const singleLocalFern: OrcaBot = {
    id: 'bot-1',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }

  // 1) Two saved bots resolving to the same existing local bot -> BLOCKED!
  const sameTargetCollision = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern-a', 'fern-b'] },
      remoteConfig: duplicateSavedConfig,
      orcaBots: [singleLocalFern],
      localBotFiles: { 'bot-1': { soul: '', skills: [], memory: { index: null, files: [] } } }
    })
  )
  assert.equal(sameTargetCollision.plan.actions.length, 0)
  assert.equal(sameTargetCollision.plan.conflicts.length, 2)
  assert.match(sameTargetCollision.plan.conflicts[0]!.message, /fern-a.*fern-b.*Fern/)

  // 2) Two saved bots sharing the same display name when neither exists locally yet -> BLOCKED!
  const duplicateOfferCollision = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern-a', 'fern-b'] },
      remoteConfig: duplicateSavedConfig,
      orcaBots: []
    })
  )
  assert.equal(duplicateOfferCollision.plan.actions.length, 0)
  assert.equal(duplicateOfferCollision.plan.conflicts.length, 2)
  assert.match(duplicateOfferCollision.plan.conflicts[0]!.message, /share the same display name/)

  // 3) Multiple local Orca bots sharing the same case-insensitive display name with no localState match -> BLOCKED!
  const ambiguousLocal = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      orcaBots: [
        { id: 'bot-1', name: 'Fern', agent: 'claude', paused: false, choices: null },
        { id: 'bot-2', name: 'fern', agent: 'claude', paused: false, choices: null }
      ]
    })
  )
  assert.equal(ambiguousLocal.plan.actions.length, 0)
  assert.equal(ambiguousLocal.plan.conflicts.length, 1)
  assert.match(ambiguousLocal.plan.conflicts[0]!.message, /Multiple local Orca bots/)
})

test('v0.2.1: restore and import-blueprint block missing agents and unavailable models, while respecting modelsKnown: false', async () => {
  const available = [
    { agent: 'claude', models: ['claude-opus-5-6', 'claude-sonnet-5-6'], modelsKnown: true },
    { agent: 'copilot', models: [], modelsKnown: false }
  ]

  // 1) Missing agent on restore -> blocked naming the exact agent
  const missingAgent = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['otto'] },
      workspaceSources: {
        otto: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: ottoBlueprint(),
          shortId: 'abcd1234'
        }
      },
      availableAgents: available
    })
  )
  assert.equal(missingAgent.plan.actions.length, 0)
  assert.equal(missingAgent.plan.conflicts.length, 1)
  assert.match(missingAgent.plan.conflicts[0]!.message, /Agent "codex".*"Otto"/)

  // 2) Unavailable model on restore -> blocked naming both model and agent
  const missingModel = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      availableAgents: available
    })
  )
  assert.equal(missingModel.plan.actions.length, 0)
  assert.equal(missingModel.plan.conflicts.length, 1)
  assert.match(
    missingModel.plan.conflicts[0]!.message,
    /Model "example-model-1".*agent "claude".*"Fern"/
  )

  // 3) Agent with modelsKnown: false (e.g. copilot returning empty models + error) -> NOT a false positive!
  const copilotConfig = samplePrivateConfig({
    bots: [
      {
        binding: { schemaVersion: SCHEMA_VERSION, slug: 'fern', source: { kind: 'private' } },
        blueprint: {
          ...fernBlueprint(),
          manifest: fernManifest({ agent: 'copilot', model: 'some-copilot-model' })
        },
        memory: { index: null, files: [] }
      }
    ]
  })
  const unknownModelsAllowed = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      remoteConfig: copilotConfig,
      availableAgents: available
    })
  )
  assert.deepEqual(unknownModelsAllowed.plan.conflicts, [])
  assert.equal(unknownModelsAllowed.plan.actions[0]!.kind, 'offer-bot')

  // 4) Missing agent on import-blueprint -> blocked naming the exact agent
  const importMissingAgent = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto'
      },
      settings: { privateRepoUrl: null, backupParentDir: null, orcaCliPath: null },
      repoStatus: null,
      remoteConfig: null,
      projectBlueprint: {
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto',
        revision: COMMIT_WS,
        blueprint: ottoBlueprint()
      },
      availableAgents: available
    })
  )
  assert.equal(importMissingAgent.plan.actions.length, 0)
  assert.equal(importMissingAgent.plan.conflicts.length, 1)
  assert.match(importMissingAgent.plan.conflicts[0]!.message, /Agent "codex".*"Otto"/)

  // 5) model: "default" (case-insensitive) is accepted as valid reset semantics for offer-bot and setBotLaunch!
  for (const resetModel of ['default', 'DEFAULT']) {
    const defaultModelConfig = samplePrivateConfig({
      bots: [
        {
          binding: { schemaVersion: SCHEMA_VERSION, slug: 'fern', source: { kind: 'private' } },
          blueprint: {
            ...fernBlueprint(),
            manifest: fernManifest({ agent: 'claude', model: resetModel, effort: null })
          },
          memory: { index: null, files: [] }
        }
      ]
    })
    const offerDefault = await createPlan(
      baseInput({
        request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
        remoteConfig: defaultModelConfig,
        orcaBots: [],
        availableAgents: available
      })
    )
    assert.deepEqual(offerDefault.plan.conflicts, [])
    assert.equal(offerDefault.plan.actions[0]!.kind, 'offer-bot')

    const existingFern: OrcaBot = {
      id: 'bot-fern-1',
      name: 'Fern',
      agent: 'claude',
      paused: false,
      choices: null
    }
    const updateDefault = await createPlan(
      baseInput({
        request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
        remoteConfig: defaultModelConfig,
        orcaBots: [existingFern],
        localBotFiles: {
          'bot-fern-1': { soul: 'Waters the imaginary plants.\n', skills: [], memory: { index: null, files: [] } }
        },
        availableAgents: available
      })
    )
    assert.deepEqual(updateDefault.plan.conflicts, [])
    assert.ok(updateDefault.plan.actions.some((a) => a.kind === 'configure-bot'))
  }

  // 6) File-only restore/import onto an existing local bot with matching agent and no launch update
  //    must NOT be blocked even when availableAgents omits that agent!
  const fileOnlyConfig = samplePrivateConfig({
    bots: [
      {
        binding: { schemaVersion: SCHEMA_VERSION, slug: 'fern', source: { kind: 'private' } },
        blueprint: {
          ...fernBlueprint('Updated soul.\n'),
          manifest: fernManifest({ agent: 'claude', model: null, effort: null, tools: [] })
        },
        memory: { index: null, files: [] }
      }
    ]
  })
  const existingClaudeFern: OrcaBot = {
    id: 'bot-fern-1',
    name: 'Fern',
    agent: 'claude',
    paused: false,
    choices: null
  }
  const fileOnlyRestore = await createPlan(
    baseInput({
      request: { kind: 'restore', projectSlugs: [], botSlugs: ['fern'] },
      remoteConfig: fileOnlyConfig,
      orcaBots: [existingClaudeFern],
      localBotFiles: {
        'bot-fern-1': { soul: '', skills: [], memory: { index: null, files: [] } }
      },
      availableAgents: []
    })
  )
  assert.deepEqual(fileOnlyRestore.plan.conflicts, [])
  assert.ok(fileOnlyRestore.plan.actions.some((a) => a.kind === 'write-bot-files'))
  assert.equal(fileOnlyRestore.effects.botUpdates[0]!.launch, null)

  const fileOnlyImport = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto'
      },
      settings: { privateRepoUrl: null, backupParentDir: null, orcaCliPath: null },
      repoStatus: null,
      remoteConfig: null,
      orcaBots: [{ id: 'bot-otto-1', name: 'Otto', agent: 'codex', paused: false, choices: null }],
      localBotFiles: {
        'bot-otto-1': { soul: '', skills: [], memory: { index: null, files: [] } }
      },
      projectBlueprint: {
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'otto',
        revision: COMMIT_WS,
        blueprint: ottoBlueprint()
      },
      availableAgents: []
    })
  )
  assert.deepEqual(fileOnlyImport.plan.conflicts, [])
  assert.ok(fileOnlyImport.plan.actions.some((a) => a.kind === 'write-bot-files'))
})

test('v0.2.1 review: switching workspace bot from project A (Otto) to project B (Sage) with no live ID is blocked with zero memory mix, and sequential same-name imports are blocked', async () => {
  const moonGarden: ProjectSpec = {
    schemaVersion: SCHEMA_VERSION,
    slug: 'moon-garden',
    name: 'Moon Garden',
    repoUrl: 'https://github.com/acme/moon-garden.git',
    baseRef: 'main',
    directory: 'moon-garden'
  }
  const configWithTwoProjects = samplePrivateConfig({
    projects: [teapotProject(), moonGarden],
    bots: [
      {
        binding: {
          schemaVersion: SCHEMA_VERSION,
          slug: 'otto',
          source: { kind: 'workspace', projectSlug: 'teapot', path: '.menagerie/bots/otto' }
        },
        blueprint: null,
        memory: { index: '- Old bot memory\n', files: [] }
      }
    ]
  })
  const sageBp: BotBlueprint = {
    manifest: ottoManifest({ slug: 'otto', name: 'Sage' }),
    soul: 'Sage instructions.\n',
    skills: []
  }
  const localSage: OrcaBot = {
    id: 'bot-sage-new',
    name: 'Sage',
    agent: 'codex',
    paused: false,
    choices: null
  }
  const crossProjectHijack = await createPlan(
    baseInput({
      request: {
        kind: 'save',
        projects: [],
        bots: [
          {
            orcaBotId: 'bot-sage-new',
            slug: 'otto',
            source: { kind: 'workspace', projectSlug: 'moon-garden', path: '.menagerie/bots/otto' },
            manifest: { ...ottoManifest({ slug: 'otto', name: 'Sage' }), purpose: null }
          }
        ]
      },
      remoteConfig: configWithTwoProjects,
      localState: null,
      orcaBots: [localSage],
      localBotFiles: {
        'bot-sage-new': {
          soul: 'Sage instructions.\n',
          skills: [],
          memory: { index: '- Sage memory\n', files: [] }
        }
      },
      workspaceSources: {
        otto: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_WS,
          blueprint: sageBp,
          shortId: 'dest1234'
        }
      },
      existingWorkspaceSources: {
        otto: {
          baseRef: 'main',
          workspaceBaseRevision: COMMIT_B,
          blueprint: ottoBlueprint(),
          shortId: 'old12345'
        }
      }
    })
  )
  assert.equal(crossProjectHijack.plan.actions.length, 0)
  assert.equal(crossProjectHijack.effects.nextPrivateConfig, null)
  assert.equal(crossProjectHijack.plan.conflicts.length, 1)
  assert.match(crossProjectHijack.plan.conflicts[0]!.message, /Slug "otto".*"Otto".*"Sage"/)

  // Sequential same-name import: local bot "Fern" already linked to "fern-a" blocks importing "fern-b".
  const sequentialImportBlocked = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'fern-b'
      },
      settings: { privateRepoUrl: null, backupParentDir: null, orcaCliPath: null },
      repoStatus: null,
      remoteConfig: null,
      localState: {
        schemaVersion: SCHEMA_VERSION,
        lastSyncedCommit: null,
        lastSyncedAt: null,
        projects: [],
        bots: [{ slug: 'fern-a', orcaBotId: 'bot-fern-1', syncedDigest: null }]
      },
      orcaBots: [{ id: 'bot-fern-1', name: 'Fern', agent: 'claude', paused: false, choices: null }],
      localBotFiles: {
        'bot-fern-1': { soul: 'Fern A.\n', skills: [], memory: { index: null, files: [] } }
      },
      projectBlueprint: {
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'main',
        botSlug: 'fern-b',
        revision: COMMIT_WS,
        blueprint: {
          ...fernBlueprint('Fern B.\n'),
          manifest: fernManifest({ slug: 'fern-b', name: 'Fern' })
        }
      }
    })
  )
  assert.equal(sequentialImportBlocked.plan.actions.length, 0)
  assert.equal(sequentialImportBlocked.plan.conflicts.length, 1)
  assert.match(sequentialImportBlocked.plan.conflicts[0]!.message, /fern-a.*fern-b/)

  // Cross-scope knownBotOwners: importing a different slug from another branch onto a bot
  // already owned by "otto" blocks even when the current branch's localState is empty.
  const crossBranchBlocked = await createPlan(
    baseInput({
      request: {
        kind: 'import-blueprint',
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'other',
        botSlug: 'otto-other'
      },
      settings: { privateRepoUrl: null, backupParentDir: null, orcaCliPath: null },
      repoStatus: null,
      remoteConfig: null,
      localState: null,
      knownBotOwners: { 'bot-otto-1': ['otto'] },
      orcaBots: [{ id: 'bot-otto-1', name: 'Otto', agent: 'codex', paused: false, choices: null }],
      localBotFiles: {
        'bot-otto-1': { soul: 'Otto main.\n', skills: [], memory: { index: null, files: [] } }
      },
      projectBlueprint: {
        repoUrl: 'https://github.com/acme/teapot.git',
        baseRef: 'other',
        botSlug: 'otto-other',
        revision: COMMIT_WS,
        blueprint: {
          ...ottoBlueprint('Otto other.\n'),
          manifest: ottoManifest({ slug: 'otto-other', name: 'Otto' })
        }
      }
    })
  )
  assert.equal(crossBranchBlocked.plan.actions.length, 0)
  assert.equal(crossBranchBlocked.plan.conflicts.length, 1)
  assert.match(crossBranchBlocked.plan.conflicts[0]!.message, /otto.*otto-other/)

  // File-only restore and import digests must stay identical regardless of availableAgents changes.
  const fileOnlyRestoreConfig = samplePrivateConfig({
    bots: [
      {
        binding: { schemaVersion: SCHEMA_VERSION, slug: 'fern', source: { kind: 'private' } },
        blueprint: {
          ...fernBlueprint('Updated soul.\n'),
          manifest: fernManifest({ agent: 'claude', model: null, effort: null, tools: [] })
        },
        memory: { index: null, files: [] }
      }
    ]
  })
  const restoreBase = {
    request: { kind: 'restore' as const, projectSlugs: [], botSlugs: ['fern'] },
    remoteConfig: fileOnlyRestoreConfig,
    orcaBots: [{ id: 'bot-fern-1', name: 'Fern', agent: 'claude', paused: false, choices: null }],
    localBotFiles: {
      'bot-fern-1': { soul: '', skills: [], memory: { index: null, files: [] } }
    }
  }
  const restoreEmptyAgents = await createPlan(baseInput({ ...restoreBase, availableAgents: [] }))
  const restoreNullAgents = await createPlan(baseInput({ ...restoreBase, availableAgents: null }))
  const restoreUnrelatedAgents = await createPlan(
    baseInput({
      ...restoreBase,
      availableAgents: [{ agent: 'codex', models: ['gpt-5'], modelsKnown: true }]
    })
  )
  assert.equal(restoreEmptyAgents.effects.botUpdates[0]!.launch, null)
  assert.equal(restoreEmptyAgents.digest, restoreNullAgents.digest)
  assert.equal(restoreEmptyAgents.digest, restoreUnrelatedAgents.digest)

  const importBase = {
    request: {
      kind: 'import-blueprint' as const,
      repoUrl: 'https://github.com/acme/teapot.git',
      baseRef: 'main',
      botSlug: 'otto'
    },
    settings: { privateRepoUrl: null, backupParentDir: null, orcaCliPath: null },
    repoStatus: null,
    remoteConfig: null,
    orcaBots: [{ id: 'bot-otto-1', name: 'Otto', agent: 'codex', paused: false, choices: null }],
    localBotFiles: {
      'bot-otto-1': { soul: '', skills: [], memory: { index: null, files: [] } }
    },
    projectBlueprint: {
      repoUrl: 'https://github.com/acme/teapot.git',
      baseRef: 'main',
      botSlug: 'otto',
      revision: COMMIT_WS,
      blueprint: ottoBlueprint()
    }
  }
  const importEmptyAgents = await createPlan(baseInput({ ...importBase, availableAgents: [] }))
  const importNullAgents = await createPlan(baseInput({ ...importBase, availableAgents: null }))
  assert.equal(importEmptyAgents.effects.botUpdates[0]!.launch, null)
  assert.equal(importEmptyAgents.digest, importNullAgents.digest)
})

test('Save previews and approves a missing private index even without data changes', async () => {
  const input = baseInput({
    request: { kind: 'save', bots: [], projects: [] },
    remoteConfig: { manifest: { schemaVersion: 1, kind: 'menagerie' }, bots: [], projects: [] }
  })
  const repair = await createPlan({ ...input, privateManifestMissing: true })
  assert.deepEqual(repair.effects.privateConfigChangedPaths, ['menagerie.json'])
  assert.deepEqual(repair.effects.nextPrivateConfig, input.remoteConfig)
  const existing = await createPlan(input)
  assert.deepEqual(existing.plan.actions, [])
  assert.notEqual(repair.digest, existing.digest)
})

test('Connect can set up a visible folder after connecting an unborn private repo', async () => {
  const input = baseInput()
  input.repoStatus!.headCommit = null
  input.settings.backupParentDir = '/home/alice/Backups'
  const path = '/home/alice/Backups/private'
  for (const state of ['not_created', 'behind'] as const) {
    const { plan, effects } = await createPlan({ ...input, backupFolder: { path, state, detail: '' } })
    assert.deepEqual(plan.actions.map(action => action.kind), ['update-backup-folder'])
    assert.deepEqual(effects.backupFolderUpdate, { path, mode: state === 'behind' ? 'fast-forward' : 'clone' })
    assert.equal(effects.connectRepoUrl, null)
  }
})

test('private overwrite requires fresh settings for a different owner and retains local collision checks', async () => {
  const remoteConfig = samplePrivateConfig()
  remoteConfig.bots[1].memory.index = 'Keep these line endings.\r\n'
  const files: LocalBotFiles = { soul: 'Study herbs.\r\n', memory: { index: null, files: [] }, skills: [] }
  const draft = { ...fernManifest({ name: 'Sage', tools: [] }), purpose: null }
  const planSave = (manifest: BotManifestDraft | null, overwrite = true) => createPlan(baseInput({
    request: { kind: 'save', projects: [], bots: [
      { slug: 'fern', orcaBotId: 'sage', source: { kind: 'private' }, manifest, overwrite }
    ] },
    remoteConfig, localBotFiles: { sage: files },
    orcaBots: [{ id: 'sage', name: 'Sage', agent: 'claude', paused: false, choices: null }]
  }))
  assert.match((await planSave(draft, false)).plan.conflicts[0].message, /already used/)
  assert.match((await planSave(null)).plan.conflicts[0].message, /fresh settings/)
  const { plan, effects } = await planSave(draft)
  assert.deepEqual(plan.conflicts, [])
  assert.match(plan.warnings.join(' '), /"fern".*"Sage"/)
  const next = effects.nextPrivateConfig!
  assert.deepEqual(next.projects, remoteConfig.projects)
  assert.deepEqual(next.bots[1], remoteConfig.bots[1])
  assert.deepEqual(next.bots[0].memory, files.memory)
  assert.deepEqual(next.bots[0].blueprint, { manifest: { ...draft, purpose: 'Study herbs.' },
    soul: 'Study herbs.\n', skills: [] })
  for (const folder of ['skills', 'memory']) {
    const collision = ['One', 'one'].map(name => ({ path: folder + '/' + name + '.md',
      executable: false, encoding: 'utf8' as const, content: name }))
    files.skills = folder === 'skills' ? collision : []
    files.memory.files = folder === 'memory' ? collision : []
    const blocked = await planSave(draft)
    assert.match(blocked.plan.conflicts[0].message, /case_collision/)
    assert.equal(blocked.effects.nextPrivateConfig, null)
  }
})

const STARTER_SOUL =
  '# fern\n\nDescribe fern here: what it is for, how it talks, and what it must never do.\n'
const STARTER_MEMORY =
  '# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n'

function planFernRestore(
  localBot: LocalBotFiles,
  { overwrite, memory, ...overrides }: Partial<PlanInput> & {
    overwrite?: boolean
    memory?: PrivateConfig['bots'][number]['memory']
  } = {}
) {
  const fern = samplePrivateConfig().bots[0]!
  return createPlan(
    baseInput({
      request: {
        kind: 'restore',
        projectSlugs: [],
        botSlugs: ['fern'],
        ...(overwrite === undefined ? {} : { overwrite })
      },
      remoteConfig: samplePrivateConfig({
        bots: [{ ...fern, blueprint: fernBlueprint('Backup instructions.\n'), memory: memory ?? fern.memory }]
      }),
      // The user typed the name in lowercase when making the bot again.
      orcaBots: [{ id: 'new-id', name: 'fern', agent: 'claude', paused: false, choices: null }],
      localBotFiles: { 'new-id': localBot },
      localBotTools: { 'new-id': ['almanac', 'watering-can'] },
      ...overrides
    })
  )
}

test('v0.6.0: restoring onto a new Orca bot replaces its starter files without conflicts or leftovers', async () => {
  const facts = '- The cactus likes sun\n'
  for (const crlf of [false, true]) {
    const starter = (text: string) => (crlf ? text.replaceAll('\n', '\r\n') : text)
    const local = { soul: starter(STARTER_SOUL), skills: [], memory: { index: starter(STARTER_MEMORY), files: [] } }
    for (const index of [facts, `# Notes\n\n${facts}`, STARTER_MEMORY + facts]) {
      const { plan, effects } = await planFernRestore(local, { memory: { index, files: [] } })
      assert.deepEqual(plan.conflicts, [])
      const [update] = effects.botUpdates
      assert.equal(update!.filesToWrite?.soul, 'Backup instructions.\n')
      assert.equal(update!.filesToWrite?.memory?.index, index)
      assert.deepEqual(update!.forgetFacts, [])
      assert.equal(update!.expectedLocalDigest, await digestOf(local))
      assert.deepEqual(update!.changedLocalPaths, ['MEMORY.md', 'SOUL.md', 'skills/watering/SKILL.md'])
    }
  }

  // Nothing to write when the backup has the same starter, or no MEMORY.md at all.
  const local = { soul: STARTER_SOUL, skills: [], memory: { index: STARTER_MEMORY, files: [] } }
  for (const index of [STARTER_MEMORY, null]) {
    const { effects } = await planFernRestore(local, { memory: { index, files: [] } })
    assert.equal(effects.botUpdates[0]!.filesToWrite?.memory, null)
  }

  // Customized memory still merges, and customized instructions still conflict.
  const merged = await planFernRestore(
    { ...local, memory: { index: STARTER_MEMORY + '- Local fact\n', files: [] } },
    { memory: { index: facts, files: [] } }
  )
  const index = merged.effects.botUpdates[0]!.filesToWrite!.memory!.index!
  assert.ok(index.includes('- Local fact') && index.includes('- The cactus likes sun'))
  for (const overwrite of [undefined, false]) {
    const edited = await planFernRestore({ ...local, soul: STARTER_SOUL + 'Never water at noon.\n' }, { overwrite })
    assert.deepEqual(edited.plan.conflicts.map((issue) => issue.path), ['bots/fern/SOUL.md'])
    assert.match(edited.plan.conflicts[0]!.message, /both_added/)
    assert.equal(edited.effects.botUpdates[0]?.filesToWrite ?? null, null)
    assert.equal(JSON.stringify(edited.plan).includes('overwrite'), false)
  }

  // A starter is not untouched once there is a merge base.
  const withBase = await planFernRestore(local, {
    localState: {
      schemaVersion: SCHEMA_VERSION, lastSyncedCommit: COMMIT_A, lastSyncedAt: 1, projects: [],
      bots: [{ slug: 'fern', orcaBotId: 'new-id', syncedDigest: null }]
    },
    baseBotFiles: { fern: { ...local, soul: 'Earlier instructions.\n' } }
  })
  assert.match(withBase.plan.conflicts[0]!.message, /SOUL\.md.*both_modified/)
})

test('v0.6.0: restore overwrite plans an exact copy of the backup and keeps its other checks', async () => {
  const file = (path: string, content: string) =>
    ({ path, content, encoding: 'utf8' as const, executable: false })
  const local: LocalBotFiles = {
    soul: 'My instructions.\n',
    skills: [file('skills/watering/SKILL.md', 'Mine.\n'), file('skills/Extra/SKILL.md', 'a\n'),
      file('skills/extra/SKILL.md', 'b\n')],
    memory: {
      index: STARTER_MEMORY + '\n- Local only\n- Needs little water\n',
      files: [file('memory/cactus.md', 'Mine.\n'), file('memory/extra.md', 'Extra.\n')]
    }
  }
  const memory = {
    index: '- 2026-05-01 Needs little water\n',
    files: [file('memory/cactus.md', 'Once a month.\n')]
  }
  const { plan, effects, digest } = await planFernRestore(local, { overwrite: true, memory })
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(plan.request,
    { kind: 'restore', cloneRoot: null, projectSlugs: [], botSlugs: ['fern'], overwrite: true })
  assert.equal(digest, await planDigest(plan))
  assert.match(plan.warnings.join(' '), /"fern" with the backup copy.*backed up on this computer first/)
  const [update] = effects.botUpdates
  assert.deepEqual(update!.filesToWrite, {
    soul: 'Backup instructions.\n', skills: fernBlueprint().skills, memory
  })
  assert.deepEqual(update!.changedLocalPaths, [
    'MEMORY.md', 'SOUL.md', 'memory/cactus.md', 'memory/extra.md',
    'skills/Extra/SKILL.md', 'skills/extra/SKILL.md', 'skills/watering/SKILL.md'
  ])
  assert.deepEqual(update!.forgetFacts, ['- Local only'])
  assert.equal(update!.expectedLocalDigest, await digestOf(local))

  // Files that already match need no write.
  const same = await planFernRestore(
    { soul: 'Backup instructions.\n', skills: fernBlueprint().skills, memory }, { overwrite: true, memory })
  assert.deepEqual(same.plan.conflicts, [])
  assert.equal(same.effects.botUpdates[0]?.filesToWrite ?? null, null)

  // A backup without memory clears it here too.
  const empty = await planFernRestore(local, { overwrite: true, memory: { index: null, files: [] } })
  assert.deepEqual(empty.effects.botUpdates[0]!.filesToWrite!.memory, { index: null, files: [] })
  assert.deepEqual(empty.effects.botUpdates[0]!.forgetFacts, [])

  const collision = await planFernRestore(local, { overwrite: true,
    memory: { index: null, files: [file('memory/a.md', 'a\n'), file('memory/A.md', 'b\n')] } })
  assert.match(collision.plan.conflicts[0]!.message, /case_collision/)
  const noAgent = await planFernRestore(local, { overwrite: true, availableAgents: [] })
  assert.ok(noAgent.plan.conflicts.length > 0)
})
