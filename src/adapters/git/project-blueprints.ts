import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { hasCredential, MenagerieError, parsePlanRequest, parseSlug, repoPaths } from '../../core/model.ts'
import type { BotBlueprint, BotTool } from '../../core/model.ts'
import type { GitRunner, OrcaRepo } from '../../core/ports.ts'
import { remotesEqual } from '../../core/remotes.ts'
import type { ProjectBlueprintSummary } from '../../protocol.ts'
import { scanText } from '../../security/scanner.ts'
import { allowedPaths, readBlueprintFiles } from './files.ts'
import type { RepoFile } from './files.ts'
import { UNTRACKED } from './repo.ts'
import type { TreeEntry } from './repo.ts'
import { gitFailure } from './runner.ts'

export type LoadedProjectBlueprint = BotBlueprint & {
  /** Text keyed by path relative to the bot folder, including bot.json. */
  files: Record<string, string>
  tools: BotTool[]
}

type Project = Pick<OrcaRepo, 'name' | 'path' | 'remoteUrl'> & {
  kind?: OrcaRepo['kind']
  baseRef?: string | null
}
type Source = { projectPath: string; repoUrl: string; baseRef: string; runner: GitRunner }
type Entry = TreeEntry & { size: number }

const invalid = () => new MenagerieError('invalid_config', 'This project has an invalid or unsafe bot blueprint.')
const maxFileBytes = 1024 * 1024
const maxBlueprintBytes = 8 * maxFileBytes
const maxBlueprintFiles = 200

async function git(runner: GitRunner, cwd: string, ...args: string[]) {
  const result = await runner.run({
    cwd, timeoutMs: 60_000,
    args: ['--no-optional-locks', '--no-replace-objects', '-c', 'protocol.allow=never',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', ...args]
  }, UNTRACKED)
  if (result.exitCode === 1 && args[0] === 'rev-parse' && args.includes('--quiet')) return ''
  if (result.exitCode) throw gitFailure('read the project repository', result.stderr)
  return result.stdout
}

// Resolve the ref once. Blob IDs keep reads consistent even if the branch moves during discovery.
async function tree({ runner, projectPath, repoUrl, baseRef }: Source) {
  const run = (...args: string[]) => git(runner, projectPath, ...args)
  if (!isAbsolute(projectPath) || (baseRef !== 'HEAD' &&
      !parsePlanRequest({ kind: 'import-blueprint', repoUrl, baseRef, botSlug: 'x' }).ok)) throw invalid()
  const root = (await run('rev-parse', '--show-toplevel')).trimEnd()
  if (relative(realpathSync.native(root), realpathSync.native(projectPath)) !== '' ||
      !remotesEqual((await run('config', '--get-all', 'remote.origin.url')).trimEnd(), repoUrl)) {
    throw new MenagerieError('conflict', 'The project folder does not match the requested repository.')
  }
  const explicit = baseRef === 'HEAD' || baseRef.startsWith('refs/') || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseRef)
  const resolveCommit = async (ref: string) =>
    (await run('rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}')).trimEnd()
  const revision = explicit ? await resolveCommit(baseRef) :
    await resolveCommit('refs/heads/' + baseRef) || await resolveCommit('refs/remotes/origin/' + baseRef)
  if (!revision) throw invalid()
  const listing = await run('ls-tree', '-r', '-z', '-l', revision, '--', '.menagerie/bots/')
  const bots = new Map<string, Entry[]>()
  for (const row of listing.split('\0')) {
    if (!row) continue
    const tab = row.indexOf('\t')
    const path = row.slice(tab + 1)
    const slug = path.split('/')[2]
    if (!slug || !parseSlug(slug).ok) continue
    const [mode, kind, oid, size] = row.slice(0, tab).split(/ +/)
    if (!oid || !size) throw invalid()
    const entries = bots.get(slug) ?? []
    // Keep one excess entry to reject the whole bot without retaining the rest.
    if (entries.length > maxBlueprintFiles) continue
    entries.push({
      path, oid, size: Number(size), executable: mode === '100755',
      type: mode === '120000' ? 'symlink' : kind === 'blob' && (mode === '100644' || mode === '100755') ? 'file' : 'other'
    })
    bots.set(slug, entries)
  }
  return bots
}

async function load(source: Source, botSlug: string, entries: Entry[]): Promise<LoadedProjectBlueprint> {
  if (entries.length > maxBlueprintFiles) throw invalid()
  const folder = repoPaths.workspaceBlueprint(botSlug)
  const { allowed, issues } = allowedPaths(entries, { kind: 'workspace-blueprint', botSlug })
  if (issues.length) throw invalid()
  const wanted = new Set(allowed)
  const blobs: RepoFile[] = []
  const files: Record<string, string> = {}
  let total = 0
  for (const { path, size, oid, executable } of entries) {
    if (!wanted.has(path)) continue
    total += size
    if (size > maxFileBytes || total > maxBlueprintBytes || path.includes('\uFFFD')) throw invalid()
    const text = await git(source.runner, source.projectPath, 'cat-file', 'blob', oid)
    const data = Buffer.from(text)
    if (data.length !== size || text.includes('\0') || text.includes('\uFFFD')) throw invalid()
    blobs.push({ path, data, executable })
    files[path.slice(folder.length + 1)] = text
  }
  const result = readBlueprintFiles(blobs, folder, botSlug)
  if (!result.ok) throw invalid()
  return { ...result.value, files, tools: result.value.manifest.tools }
}

export async function readProjectBlueprint(input: Source & { botSlug: string }): Promise<LoadedProjectBlueprint> {
  if (!parseSlug(input.botSlug).ok) throw invalid()
  const entries = (await tree(input)).get(input.botSlug)
  if (!entries) throw invalid()
  return load(input, input.botSlug, entries)
}

const MAX_TOOL_SUMMARY = 500

function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value
  let cut = max - 1
  if (cut > 0) {
    const code = value.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut--
  }
  return value.slice(0, cut) + '…'
}

function hasSecret(value: string): boolean {
  return hasCredential(value) || scanText('tool', value).length > 0
}

function summarizeTool(tool: BotTool): string {
  const name = hasSecret(tool.name) ? '[redacted]' : tool.name
  const target = tool.kind === 'command' ? tool.command : tool.url
  const raw = hasSecret(target)
    ? `${name} (${tool.kind === 'command' ? 'command' : 'URL'} hidden)`
    : `${name}: ${target}`
  return truncateUtf16(raw, MAX_TOOL_SUMMARY)
}

/** Only registered local checkouts are scanned. No network fallback or reads of uncommitted files. */
export async function listProjectBlueprints({
  projects, runner, readLocalWorktree = true, installedBotSlugs = []
}: {
  projects: readonly Project[]
  runner: GitRunner
  readLocalWorktree?: boolean
  installedBotSlugs?: readonly string[]
}): Promise<ProjectBlueprintSummary[]> {
  const summaries: ProjectBlueprintSummary[] = []
  if (!readLocalWorktree) return summaries
  for (const { name, path, remoteUrl, baseRef, kind } of projects) {
    if (kind === 'folder' || !path || !remoteUrl || !isAbsolute(path)) continue
    try {
      const branch = baseRef ?? (await git(runner, path, 'rev-parse', '--symbolic-full-name', 'HEAD'))
        .trimEnd().replace(/^refs\/heads\//, '')
      const ref = branch === 'HEAD' ? (await git(runner, path, 'rev-parse', 'HEAD')).trimEnd() : branch
      const source = { projectPath: path, repoUrl: remoteUrl, baseRef: ref, runner }
      for (const [botSlug, entries] of await tree(source)) {
        try {
          const { manifest } = await load(source, botSlug, entries)
          summaries.push({
            projectName: name, projectPath: path, repoUrl: remoteUrl, baseRef: ref,
            botSlug, botName: manifest.name, botAgent: manifest.agent,
            installedLocally: installedBotSlugs.includes(botSlug),
            tools: manifest.tools.map(summarizeTool)
          })
        } catch {
          // An invalid bot does not hide its neighbors.
        }
      }
    } catch {
      // Missing or mismatched checkouts do not prevent browsing other projects.
    }
  }
  const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1
  return summaries.sort((a, b) => compare(a.projectName, b.projectName) || compare(a.botSlug, b.botSlug))
}
