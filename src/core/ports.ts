// What the core needs from the outside world. Adapters live outside src/core; tests pass fakes.
// Every method rejects with a MenagerieError. Absent values are null, never undefined.
import type {
  BotBlueprint,
  BotMemory,
  JobRecord,
  LocalState,
  PortableFile,
  PrivateConfig,
  RepoVisibilityResult,
  ValidationResult,
  WorkspacePublication,
  WorkspacePublicationResult
} from './model.ts'

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number
}

/** Lets a job stop its child process, and record its pid for cleanup after a crash. */
export type RunOptions = {
  signal: AbortSignal | null
  onSpawn: ((pid: number) => void) | null
}

export type GitResult = { exitCode: number; stdout: string; stderr: string }

export interface GitRunner {
  /**
   * Runs `git` with an argument list, never through a shell, and never prompting for credentials.
   * Resolves for any exit code; rejects only when Git cannot start, times out or is cancelled.
   */
  run(
    request: { args: readonly string[]; cwd: string | null; timeoutMs: number },
    options: RunOptions
  ): Promise<GitResult>
  /**
   * Reads the repository anonymously, with every credential helper, token and SSH key turned off.
   * Reports network and tool failures as `unknown` instead of rejecting.
   */
  checkVisibility(repoUrl: string, options: RunOptions): Promise<RepoVisibilityResult>
}

export type ConfigRepoStatus = {
  /** Local checkout of the private repository. */
  path: string
  /** null before the first commit. */
  headCommit: string | null
  ahead: number
  behind: number
  dirty: boolean
}

/** The private repository's checkout, and managed clones of projects that hold blueprints. */
export interface ConfigStore {
  /** null when no private repository is connected on this computer. */
  status(): Promise<ConfigRepoStatus | null>
  /** Clones the repository, adding `menagerie.json` when it is empty. */
  connect(repoUrl: string, options: RunOptions): Promise<ConfigRepoStatus>
  /** Fetches and fast-forwards; rejects with `conflict` when histories have diverged. */
  pull(options: RunOptions): Promise<ConfigRepoStatus>
  read(): Promise<ValidationResult<PrivateConfig>>
  /** Makes the checkout match `config` without committing. Returns changed repository paths. */
  write(config: PrivateConfig): Promise<{ changedPaths: string[] }>
  /** Commits and pushes what `write` changed. Never force-pushes. */
  publish(message: string, options: RunOptions): Promise<{ commit: string }>
  /**
   * Fetches the project into a clone Menagerie manages and reads its blueprint there. Resolves the
   * branch and commit a `WorkspacePublication` must be planned from. Never touches the user's
   * checkout. `baseRef` null means the remote's default branch. Only Status and Restore
   * set `readOnly` to omit publication-specific checks on unrelated regular files.
   */
  readWorkspaceBlueprint(
    source: { repoUrl: string; baseRef: string | null; path: string; readOnly?: boolean },
    options: RunOptions
  ): Promise<{
    baseRef: string
    workspaceBaseRevision: string
    projectManifestMissing: boolean
    /** null when the folder does not exist at that commit. */
    blueprint: ValidationResult<BotBlueprint> | null
  }>
  /**
   * Commits the blueprint on `branch`, from `workspaceBaseRevision`, in the managed clone; pushes
   * it and opens a pull request into `baseRef`. The user's working tree, index, branch and stash
   * are never read or changed.
   *
   * Fetches first, and rejects without pushing: `plan_stale` when `baseRef` no longer points to
   * `workspaceBaseRevision`, `conflict` when `branch` already exists remotely. Never force-pushes
   * and never pushes to `baseRef`.
   */
  publishWorkspaceBlueprint(
    publication: WorkspacePublication,
    blueprint: BotBlueprint,
    options: RunOptions
  ): Promise<WorkspacePublicationResult>
}

/** From `orca bot list --json`. Model and effort are left out because it may not report them. */
export type OrcaBot = {
  id: string
  name: string
  agent: string
  paused: boolean
  /**
   * `choices` as reported. null means the row has none, not that the bot uses the defaults: Orca
   * 1.4.328 leaves it out when the command runs outside that bot's own chat.
   */
  choices: { codeWork: 'self' | 'workers'; questions: 'chat' | 'needs-you' } | null
}
/** From `orca repo list --json`. */
export type OrcaRepo = {
  id: string
  /** `displayName` */
  name: string
  path: string
  kind: 'git' | 'folder'
  baseRef?: string
  /** `gitRemoteIdentity?.remoteUrl ?? null` */
  remoteUrl: string | null
}

/** From `orca agent models --json`. */
export type AvailableAgentInfo = {
  agent: string
  models: string[]
  modelsKnown: boolean
}

/** `orca bot set --agent/--model/--effort`: null leaves a choice alone, `default` resets it. */
export type OrcaBotLaunch = {
  /** Switching agent clears the model and effort, so pass the ones to keep in the same call. */
  agent: string | null
  /** Switching to a model that lacks the saved effort clears that effort. */
  model: string | null
  effort: string | null
}
/** `orca bot set --code-work/--questions`: null leaves a choice alone, `default` resets it. */
export type OrcaBotWorkChoices = {
  codeWork: 'self' | 'workers' | 'default' | null
  questions: 'chat' | 'needs-you' | 'default' | null
}

export type OrcaWorktree = { id: string; path: string; hostId: string | null; botHome: boolean }

/** Public `orca` CLI commands only; never Orca's database or internal files. */
export interface OrcaCli {
  version(): Promise<string>
  listBots(): Promise<OrcaBot[]>
  /**
   * `orca bot create --offer`: only proposes the bot. It exists, and `listBots` shows it, once the
   * user accepts the card.
   *
   * Orca documents this for use inside a bot's chat, where the card appears. Do not assume it works
   * from the plugin worker: on `orca_cli_failed`, ask the user to create the bot themselves.
   */
  offerBot(offer: {
    name: string
    purpose: string
    agent: string
    model: string | null
    effort: string | null
  }): Promise<void>
  // Two methods because `orca bot set` refuses the two groups of flags in one call.
  setBotLaunch(botName: string, launch: OrcaBotLaunch): Promise<void>
  setBotWorkChoices(botName: string, choices: OrcaBotWorkChoices): Promise<void>
  /** `orca bot tools add`; `target` is the MCP server's URL or command. */
  addBotTool(botName: string, tool: { name: string; target: string }): Promise<void>
  /** Names of the bot's own tools, without those inherited from the user's agent setup. */
  listBotToolNames(botName: string): Promise<string[]>
  listRepos(): Promise<OrcaRepo[]>
  /** `orca worktree ps`: every workspace, including the folders that are bots' homes. */
  listWorktrees(): Promise<{ worktrees: OrcaWorktree[]; truncated: boolean }>
  /** `orca repo add` */
  addRepo(path: string): Promise<OrcaRepo>
  /** `orca repo set-base-ref` */
  setBaseRef(repoId: string, ref: string): Promise<void>
  /**
   * `orca agent models --json`: returns null when the command is unsupported or unavailable so
   * older Orca versions continue to work.
   */
  listAvailableAgents?(): Promise<AvailableAgentInfo[] | null>
}

/** What a workspace folder is: `outside` the bots folder, a bot's home, or a home that cannot be trusted. */
export type BotHome = { kind: 'outside' | 'invalid' | 'ambiguous' } | { kind: 'bot'; orcaBotId: string }

/** The files a user writes in a local bot's folder. */
export type LocalBotFiles = {
  /** `SOUL.md` */
  soul: string
  /** Paths start with `skills/`. */
  skills: PortableFile[]
  memory: BotMemory
}

/**
 * Local Orca bot folders. A folder is matched by the `id` in its `bot.json`, never by its name;
 * nothing else in that file is used, and it is never written.
 */
export interface BotFileStore {
  /** null when no folder has this bot id. */
  read(orcaBotId: string): Promise<LocalBotFiles | null>
  /** Whose home a folder is, by its `bot.json`. Follows no link out of the bots folder. */
  identify(path: string): Promise<BotHome>
  /**
   * Replaces the given parts; null leaves a part alone. Rejects with `conflict` and writes nothing
   * unless `digestOf(read(...))` still equals `expectedDigest`.
   */
  write(
    orcaBotId: string,
    files: { [K in keyof LocalBotFiles]: LocalBotFiles[K] | null },
    expectedDigest: string
  ): Promise<{ changedPaths: string[] }>
}

/** Plugin storage on this computer. */
export interface LocalStateStore {
  /** null before the first save. */
  loadState(): Promise<LocalState | null>
  saveState(state: LocalState): Promise<void>
  /** The latest job, or null. Only one job runs at a time. */
  loadJob(): Promise<JobRecord | null>
  saveJob(job: JobRecord): Promise<void>
}
