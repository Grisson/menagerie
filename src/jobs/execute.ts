import { backupFolder, unsafe } from './backup.ts'
import { cloneProject } from '../adapters/git/projects.ts'
import { digestOf, hasCredential, MenagerieError, type JobRecord } from '../core/model.ts'
import { botFilesDigest } from '../core/plan.ts'
import { pathsEqual } from '../core/paths.ts'
import { scanText } from '../security/scanner.ts'
import { checkCancelled, type Runtime } from './runtime.ts'
import type { Prepared } from './plan.ts'

function safeDiagnosticValue(value: string): string {
  return hasCredential(value) || scanText('diagnostic', value).length > 0 ? '[redacted]' : value
}

export async function execute(r: Runtime, prepared: Prepared,
  published: (result: JobRecord['publications'][number]) => Promise<void>) {
  if (prepared.plan.conflicts.length > 0) {
    throw new MenagerieError('conflict', 'Refused to execute a plan with unresolved conflicts.')
  }
  const { input, effects, url, confirm, botIds, targets } = prepared
  const { request, remoteConfig, workspaceSources } = input
  const retry = request.kind === 'import-blueprint' ? 'import again' : 'restore again'
  const { options, store, cli, host, baseBotFiles } = r
  const { localState, baseBotManifests, pendingBlueprints } = host
  checkCancelled(options)
  async function finishBackup() {
    let folder = prepared.folder
    if (effects.backupFolderUpdate) {
      try {
        folder = await backupFolder(r, await store.status(), await cli.listRepos(), [], true)
      } catch {
        return 'Backup folder update skipped. Check the private repository and Orca connection.'
      }
    }
    return folder && (unsafe(folder) || (effects.backupFolderUpdate && folder.state !== 'up_to_date'))
      ? 'Backup folder left alone. ' + folder.detail : null
  }
  if (confirm && url) await r.confirm(url)
  if (request.kind === 'connect') {
    if (effects.connectRepoUrl) await store.connect(effects.connectRepoUrl, options)
    return finishBackup()
  }

  let commit = prepared.plan.baseCommit
  function project(slug: string, orcaRepoId: string, path: string) {
    localState.projects = localState.projects.filter(item => item.slug !== slug)
    localState.projects.push({ slug, orcaRepoId, path })
  }
  if (request.kind === 'save') {
    for (const { publication, blueprint } of effects.workspaceBlueprints) {
      checkCancelled(options)
      const result = await store.publishWorkspaceBlueprint(publication, blueprint, options)
      await published({ ...result, botSlug: publication.botSlug })
      pendingBlueprints[publication.botSlug] = await digestOf(blueprint)
      await r.save()
    }
    if (effects.nextPrivateConfig) {
      checkCancelled(options)
      const { changedPaths } = await store.write(effects.nextPrivateConfig)
      // The Git writer serializes the whole configuration, including hand-formatted JSON.
      if (request.bots.some(bot => bot.overwrite) && changedPaths.some(path =>
        (path.startsWith('bots/') && !request.bots.some(bot => path.startsWith(`bots/${bot.slug}/`))) ||
        (path.startsWith('projects/') && !effects.privateConfigChangedPaths.includes(path)))) {
        throw new MenagerieError('conflict', 'Overwriting this backup would change another bot or project.')
      }
      checkCancelled(options)
      commit = (await store.publish('Save Menagerie configuration', options)).commit
    }
    for (const { slug, orcaRepoId } of request.projects) {
      project(slug, orcaRepoId, input.orcaRepos.find(repo => repo.id === orcaRepoId)!.path)
    }
  } else if (request.kind === 'publish-blueprint') {
    for (const { publication, blueprint } of effects.workspaceBlueprints) {
      checkCancelled(options)
      const result = await store.publishWorkspaceBlueprint(publication, blueprint, options)
      await published({ ...result, botSlug: publication.botSlug })
      pendingBlueprints[publication.botSlug] = await digestOf(blueprint)
      await r.save()
    }
  } else {
    for (const [slug, path] of targets) {
      checkCancelled(options)
      const clone = effects.projectClones.find(item => item.slug === slug)
      if (clone) await cloneProject(r.runner, { repoUrl: clone.repoUrl, destination: path }, options)
      const registration = effects.projectRegistrations.find(item => item.slug === slug)
      const repo = registration ? await cli.addRepo(path)
        : input.orcaRepos.find(item => pathsEqual(item.path, path, input.platform, input.homeDir))!
      if (registration?.baseRef) await cli.setBaseRef(repo.id, registration.baseRef)
      project(slug, repo.id, path)
      await r.save()
    }
    for (const offer of effects.botOffers) {
      checkCancelled(options)
      try { await cli.offerBot(offer) } catch (error) {
        if (!(error instanceof MenagerieError && error.code === 'orca_cli_failed')) throw error
        throw new MenagerieError('orca_cli_failed', 'Create the bot in Orca using the checklist, then ' + retry + '.')
      }
    }
  }

  for (const [slug, orcaBotId] of botIds) {
    checkCancelled(options)
    const update = effects.botUpdates.find(item => item.botSlug === slug)
    if (update) {
      const { botName, orcaBotId, launch, filesToWrite, forgetFacts } = update
      if (filesToWrite || forgetFacts.length) {
        if (await cli.isBotBusy(botName)) {
          throw new MenagerieError('conflict', 'Wait until the bot is idle, then ' + retry + '.', true)
        }
        checkCancelled(options)
      }
      if (launch) {
        try {
          await cli.setBotLaunch(botName, launch)
        } catch (error) {
          if (error instanceof MenagerieError && error.code === 'orca_cli_failed') {
            const targetAgent = launch.agent ?? input.orcaBots.find(item => item.id === orcaBotId)?.agent ?? null
            const safeBot = safeDiagnosticValue(botName)
            const safeAgent = targetAgent ? safeDiagnosticValue(targetAgent) : null
            const safeModel = launch.model ? safeDiagnosticValue(launch.model) : null
            const detail = [
              safeAgent ? `agent "${safeAgent}"` : null,
              safeModel ? `model "${safeModel}"` : null
            ].filter(Boolean).join(' and ')
            throw new MenagerieError(
              'orca_cli_failed',
              detail
                ? `Could not configure bot "${safeBot}" with ${detail}. Check that it is available in Orca, then ${retry}.`
                : `Could not configure launch settings for bot "${safeBot}". Check that the agent and model are available in Orca, then ${retry}.`
            )
          }
          throw error
        }
      }
      if (filesToWrite || forgetFacts.length) {
        checkCancelled(options)
        if (filesToWrite) await r.files.write(orcaBotId, filesToWrite, update.expectedLocalDigest)
        for (const line of forgetFacts) await cli.forgetBotMemory(botName, line.replace(/^\s*-\s+/, ''))
      }
      for (const tool of update.toolsToAdd) await cli.addBotTool(botName, tool)
    }
    const previous = localState.bots.find(item => item.slug === slug)
    if (previous?.orcaBotId !== orcaBotId) {
      delete baseBotManifests[slug]
      delete baseBotFiles[slug]
    }
    const remote = remoteConfig?.bots.find(item => item.binding.slug === slug)
    const local = input.localBotFiles[orcaBotId]!
    if (request.kind === 'import-blueprint') {
      const { manifest, soul, skills } = input.projectBlueprint!.blueprint
      baseBotFiles[slug] = { soul, skills, memory: { index: null, files: [] } }
      baseBotManifests[slug] = manifest
    } else if (request.kind === 'publish-blueprint') {
      const current = workspaceSources[slug]?.blueprint ?? null
      baseBotFiles[slug] = {
        soul: current?.soul ?? '', skills: current?.skills ?? [], memory: { index: null, files: [] }
      }
    } else if (request.kind === 'restore') {
      const blueprint = remote!.blueprint ?? workspaceSources[slug].blueprint!
      baseBotFiles[slug] = { soul: blueprint.soul, skills: blueprint.skills, memory: remote!.memory }
      // Remember the checklist even when no launch settings needed changing.
      baseBotManifests[slug] = blueprint.manifest
    } else {
      const source = request.bots.find(item => item.slug === slug)!.source
      if (source.kind === 'private') {
        delete pendingBlueprints[slug]
        baseBotFiles[slug] = local
      } else {
        // The PR is pending. Only the existing target branch can supply a blueprint base.
        const current = workspaceSources[slug].blueprint
        baseBotFiles[slug] = {
          soul: current?.soul ?? '', skills: current?.skills ?? [], memory: local.memory
        }
      }
    }
    localState.bots = localState.bots.filter(item => item.slug !== slug)
    r.writeBase(slug, baseBotFiles[slug])
    localState.bots.push({ slug, orcaBotId, syncedDigest: await botFilesDigest(baseBotFiles[slug]) })
    if (request.kind === 'restore') await r.save()
  }
  checkCancelled(options)
  if (request.kind === 'import-blueprint' || request.kind === 'publish-blueprint') {
    if (botIds.size) await r.save()
    return null
  }
  localState.lastSyncedCommit = commit
  localState.lastSyncedAt = Date.now()
  await r.save()
  return finishBackup()
}
