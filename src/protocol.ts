// The panel <-> worker contract, declared once for both sides. Every field is present in every
// message: absent values are null, because Orca rejects replies that contain undefined.
import type {
  BotSource,
  ErrorInfo,
  JobRecord,
  MenagerieSettings,
  Plan,
  PlanRequest,
  RepoVisibilityResult,
  ValidationIssue
} from './core/model.ts'

/** Expected failures are replies: Orca reduces most thrown errors to `action_failed`. */
export type Reply<T> = { ok: true; value: T } | { ok: false; error: ErrorInfo }

export type SyncState =
  | 'in_sync'
  | 'local_changes'
  | 'remote_changes'
  | 'conflict'
  /** Saved in the private repository but not on this computer. */
  | 'not_installed'
  /** On this computer but not saved. */
  | 'not_saved'
  | 'unknown'

export type ItemStatus = {
  /** null until the item is saved. */
  slug: string | null
  /** Orca's repo or bot id; null when not on this computer. */
  orcaId: string | null
  name: string
  state: SyncState
  detail: string | null
  /** Where a saved bot's blueprint lives. Only saved bots have it. */
  source?: BotSource
}

export type BackupFolderState = 'not_created' | 'up_to_date' | 'behind' | 'dirty' | 'diverged' | 'conflict'
export type BackupFolderStatus = { path: string; state: BackupFolderState; detail: string }

export type ProjectBlueprintSummary = {
  projectName: string
  projectPath: string
  repoUrl: string
  baseRef: string
  botSlug: string
  botName: string
  botAgent: string
  installedLocally: boolean
}

export type LocalBotSummary = {
  orcaBotId: string
  name: string
  agent: string
  suggestedSlug: string
}

/**
 * The bot whose home is the focused workspace. Anything Menagerie cannot prove is `not_bot` or
 * `unavailable`, never a guess. `workspaceId` is the one the worker saw.
 */
export type CurrentBotResult =
  | { kind: 'bot'; workspaceId: string; bot: LocalBotSummary }
  | { kind: 'not_bot'; workspaceId: string | null; reason: 'no_workspace' | 'not_bot_workspace' }
  | {
      kind: 'unavailable'
      workspaceId: string | null
      reason: 'host_unavailable' | 'ambiguous' | 'truncated' | 'remote_host' | 'mismatch'
    }

export type PlanPreview = { plan: Plan; digest: string }

export type LocalProjectSummary = {
  orcaRepoId: string
  name: string
  path: string
  repoUrl: string
  baseRef: string | null
}

export type StatusSnapshot = {
  settings: MenagerieSettings
  backupFolder: BackupFolderStatus | null
  projectBlueprints: readonly ProjectBlueprintSummary[]
  /** Local Orca bots on this computer, populated even without a private repository. */
  localBots?: readonly LocalBotSummary[]
  /** Registered Orca Git projects with safe remote URLs, populated even without a private repository. */
  localProjects?: readonly LocalProjectSummary[]
  /** Problems with the plugin's settings. */
  settingsIssues: ValidationIssue[]
  /** null until a private repository is connected. */
  repo: {
    url: string
    headCommit: string | null
    ahead: number
    behind: number
    dirty: boolean
  } | null
  /** Problems found in the private repository's files. */
  configIssues: ValidationIssue[]
  projects: ItemStatus[]
  bots: ItemStatus[]
  /** The latest job, running or finished. */
  job: JobRecord | null
  lastSyncedAt: number | null
}

export type DoctorCheck = {
  id: string
  label: string
  result: 'ok' | 'warning' | 'error' | 'unknown'
  detail: string | null
  /** What the user can do about it. */
  fix: string | null
}
export type DoctorReport = { checks: DoctorCheck[]; checkedAt: number }

declare module 'orca' {
  interface PluginRequests {
    'settings.save': { input: MenagerieSettings; output: Reply<MenagerieSettings> }
    'status.get': { output: Reply<StatusSnapshot> }
    'doctor.run': { output: Reply<DoctorReport> }
    'repo.checkVisibility': { input: { repoUrl: string }; output: Reply<RepoVisibilityResult> }
    /** Quick: reads no Git repository. `workspaceId` is the one the panel saw; a different one is a `mismatch`. */
    'bot.current': { input: { workspaceId?: string | null }; output: Reply<CurrentBotResult> }
    /**
     * Changes nothing. The panel shows the plan, including the repository, base revision and branch
     * of each `workspacePublications` entry, and approves it all by its digest.
     */
    'plan.create': { input: PlanRequest; output: Reply<PlanPreview> }
    /**
     * Like `plan.create`, for a save, restore or publish of only the focused bot. `job.start` checks
     * the focused bot again and answers `plan_stale` if it changed.
     */
    'plan.createForBot': {
      input: { workspaceId: string; orcaBotId: string; request: PlanRequest }
      output: Reply<PlanPreview>
    }
    /**
     * Answers once the job has started. `plan_stale` when the digest is not the latest plan's. If a
     * workspace base revision moves later, the job itself fails with `plan_stale`. Published
     * branches and pull requests are in the job's `publications`.
     */
    'job.start': { input: { planDigest: string }; output: Reply<JobRecord> }
    'job.get': { input: { jobId: string }; output: Reply<JobRecord> }
    'job.cancel': { input: { jobId: string }; output: Reply<JobRecord> }
  }
  interface PluginPanelEvents {
    'status.changed': StatusSnapshot
    'job.changed': JobRecord
  }
}
