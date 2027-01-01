// Turns validated documents into repository files, and repository files back into documents.
import {
  canonicalJson,
  parseBinding,
  parseBlueprint,
  parseBotManifest,
  parseJsonText,
  parseManifest,
  parsePrivateConfig,
  parseProject,
  repoPaths
} from '../../core/model.ts'
import type {
  BotBlueprint,
  PortableFile,
  PrivateConfig,
  ValidationIssue,
  ValidationResult
} from '../../core/model.ts'
import { classifyFiles, isPortablePath } from '../../security/allowlist.ts'
import type { AllowlistTarget, DiscoveredFile } from '../../security/allowlist.ts'
import { scanFileName, scanFiles, scanRemoteUrl, scanTool } from '../../security/scanner.ts'
import type { SecretFinding } from '../../security/scanner.ts'

export type RepoFile = { path: string; data: Buffer; executable: boolean }

const textFile = (path: string, text: string): RepoFile => ({
  path,
  data: Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8'),
  executable: false
})

function fromPortable(folder: string, { path, encoding, content, executable }: PortableFile): RepoFile {
  return encoding === 'base64'
    ? { path: `${folder}/${path}`, data: Buffer.from(content, 'base64'), executable }
    : { ...textFile(`${folder}/${path}`, content), executable }
}

/** null when the bytes are not text that survives a round trip. */
function decodeText(data: Buffer): string | null {
  const text = data.toString('utf8')
  return !text.includes('\0') && Buffer.from(text, 'utf8').equals(data) ? text : null
}

function toPortable({ path, data, executable }: RepoFile): PortableFile {
  const text = decodeText(data)
  return text === null
    ? { path, encoding: 'base64', content: data.toString('base64'), executable }
    : { path, encoding: 'utf8', content: text, executable }
}

// --- Writing ------------------------------------------------------------------------------------

/** Kept in the private repository beside the files the allowlist names. */
export const SUPPORT_FILES: readonly RepoFile[] = [
  textFile('.gitattributes', '* text=auto eol=lf\n'),
  textFile(
    '.gitignore',
    `# Written by Menagerie. These never belong in this repository.
.env*
*.key
*.pem
*.ppk
*.p12
*.pfx
*.jks
*.keystore
*.enc
id_rsa*
id_dsa*
id_ecdsa*
id_ed25519*
*.sqlite*
*.db*
cookies*
.netrc
.npmrc
.pypirc
.git-credentials
.orca/
.claude/
.agents/
AGENTS.md
CLAUDE.md
`
  )
]

export const PROJECT_MANIFEST = textFile(
  repoPaths.projectManifest, canonicalJson({ schemaVersion: 1, kind: 'menagerie-project' })
)

export function blueprintFiles(folder: string, { manifest, soul, skills }: BotBlueprint): RepoFile[] {
  return [
    textFile(`${folder}/bot.json`, canonicalJson(manifest)),
    textFile(`${folder}/SOUL.md`, soul),
    ...skills.map((file) => fromPortable(folder, file))
  ]
}

export function privateFiles({ manifest, projects, bots }: PrivateConfig): RepoFile[] {
  return [
    textFile(repoPaths.manifest, canonicalJson(manifest)),
    ...projects.map((project) => textFile(repoPaths.project(project.slug), canonicalJson(project))),
    ...bots.flatMap(({ binding, blueprint, memory }) => [
      textFile(repoPaths.botBinding(binding.slug), canonicalJson(binding)),
      ...(blueprint ? blueprintFiles(repoPaths.privateBlueprint(binding.slug), blueprint) : []),
      ...(memory.index === null ? [] : [textFile(repoPaths.botMemoryIndex(binding.slug), memory.index)]),
      ...memory.files.map((file) => fromPortable(`bots/${binding.slug}`, file))
    ])
  ]
}

// --- Scanning -----------------------------------------------------------------------------------

export const scanRepoFiles = (files: readonly RepoFile[]): SecretFinding[] => scanFiles(files.map(toPortable))

/** Stricter than scanning `bot.json` as text: long random parts of an address count as well. */
export const scanBlueprintTools = (folder: string, { manifest }: BotBlueprint): SecretFinding[] =>
  manifest.tools.flatMap((tool) => scanTool(`${folder}/bot.json`, tool))

export const scanPrivateAddresses = ({ projects, bots }: PrivateConfig): SecretFinding[] => [
  ...projects.flatMap(({ slug, repoUrl }) => scanRemoteUrl(repoPaths.project(slug), repoUrl)),
  ...bots.flatMap(({ binding, blueprint }) =>
    blueprint ? scanBlueprintTools(repoPaths.privateBlueprint(binding.slug), blueprint) : []
  )
]

// --- Reading ------------------------------------------------------------------------------------

/** A file name to show: anyone can put a secret in one. */
const shownPath = (path: string) =>
  isPortablePath(path) && scanFileName(path).every(({ rule }) => rule === 'secret-file') ? path : '[redacted]'

/** What the allowlist lets through, and an issue for everything it refuses. */
export function allowedPaths(
  entries: readonly DiscoveredFile[],
  target: AllowlistTarget
): { allowed: string[]; issues: ValidationIssue[] } {
  const { allowed, rejected } = classifyFiles(entries, target)
  return { allowed, issues: rejected.map(({ path, reason }) => ({ path: shownPath(path), message: reason })) }
}

/** Collects every problem instead of stopping at the first. */
function reader(files: readonly RepoFile[]) {
  const byPath = new Map(files.map((file) => [file.path, file]))
  const issues: ValidationIssue[] = []
  const report = (path: string, message: string) => {
    issues.push({ path, message })
    return null
  }
  function text(path: string): string | null {
    const file = byPath.get(path)
    if (!file) return report(path, 'is missing')
    return decodeText(file.data) ?? report(path, 'is not UTF-8 text')
  }
  function json<T>(path: string, parse: (input: unknown) => ValidationResult<T>): T | null {
    const source = text(path)
    if (source === null) return null
    const result = parseJsonText(source, parse)
    if (result.ok) return result.value
    for (const issue of result.issues) report(`${path}: ${issue.path}`, issue.message)
    return null
  }
  /** Files in `folder/inner/`, with paths starting at `inner`. */
  const tree = (folder: string, inner: string): PortableFile[] =>
    files
      .filter(({ path }) => path.startsWith(`${folder}/${inner}/`))
      .map((file) => toPortable({ ...file, path: file.path.slice(folder.length + 1) }))
      .sort((a, b) => (a.path < b.path ? -1 : 1))

  function blueprint(folder: string, slug: string): BotBlueprint | null {
    const manifest = json(`${folder}/bot.json`, parseBotManifest)
    const soul = text(`${folder}/SOUL.md`)
    if (manifest === null || soul === null) return null
    if (manifest.slug !== slug) return report(`${folder}/bot.json: $.slug`, 'must match its folder')
    const result = parseBlueprint({ manifest, soul, skills: tree(folder, 'skills') })
    if (result.ok) return result.value
    for (const issue of result.issues) report(`${folder}: ${issue.path}`, issue.message)
    return null
  }
  return { byPath, issues, report, text, json, tree, blueprint }
}

export function readBlueprintFiles(
  files: readonly RepoFile[],
  folder: string,
  slug: string
): ValidationResult<BotBlueprint> {
  const { blueprint, issues } = reader(files)
  const value = blueprint(folder, slug)
  return value === null ? { ok: false, issues } : { ok: true, value }
}

export function readPrivateFiles(files: readonly RepoFile[]): ValidationResult<PrivateConfig> {
  const { byPath, issues, report, text, json, tree, blueprint } = reader(files)
  const slugsIn = (pattern: RegExp) =>
    [...new Set(files.flatMap(({ path }) => pattern.exec(path)?.[1] ?? []))].sort()

  const manifest = json(repoPaths.manifest, parseManifest)
  const projects = slugsIn(/^projects\/([^/]+)\.json$/).map((slug) => {
    const project = json(repoPaths.project(slug), parseProject)
    return project && project.slug !== slug
      ? report(`${repoPaths.project(slug)}: $.slug`, 'must match its file name')
      : project
  })
  const bots = slugsIn(/^bots\/([^/]+)\//).map((slug) => {
    const binding = json(repoPaths.botBinding(slug), parseBinding)
    if (binding && binding.slug !== slug) {
      return report(`${repoPaths.botBinding(slug)}: $.slug`, 'must match its folder')
    }
    const folder = repoPaths.privateBlueprint(slug)
    const index = repoPaths.botMemoryIndex(slug)
    const hasBlueprint = files.some(({ path }) => path.startsWith(`${folder}/`))
    return {
      binding,
      blueprint: hasBlueprint || binding?.source.kind === 'private' ? blueprint(folder, slug) : null,
      memory: { index: byPath.has(index) ? text(index) : null, files: tree(`bots/${slug}`, 'memory') }
    }
  })
  return issues.length > 0 ? { ok: false, issues } : parsePrivateConfig({ manifest, projects, bots })
}
