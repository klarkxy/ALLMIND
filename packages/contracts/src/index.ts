/** Public ALLMIND API contract. IDs are opaque and server generated. */
export { HARNESSES, getHarness, DEFAULT_HARNESS_ID, CLI_ADAPTER_VERSION } from './harnesses.ts'
export type { HarnessDefinition, ProfileCapabilities } from './harnesses.ts'
export type Id = string
export type ISODate = string
export type WorkspaceKind = 'git' | 'files'
export type AccessMode = 'read-only' | 'workspace-write'
export type AttendanceMode = 'manual' | 'bounded-unattended'
export type ExecutionBoundaryMode = 'whole-range' | 'native-tools' | 'trusted-host'

/** Claim-time intent. Historical runs without this field have unknown full configuration. */
export interface ExecutionSnapshot {
  schemaVersion: 1
  harnessId: string
  adapterVersion: string
  config: Record<string, unknown>
  accessMode: AccessMode
  attendance: AttendanceMode
  isolationRequirement: 'trusted-host' | 'full'
  /** Frozen boundary; absent on historical snapshots means unknown. */
  boundaryMode?: ExecutionBoundaryMode
  capacityKey: string
  sourceSelection: { kind: WorkspaceKind; baseRef: string | null }
}

/** Bound exactly once after preparation and before the first model request. */
export interface RunInputBinding {
  executionSnapshotDigest: string
  baseRef: string | null
  materializedDigest: string
  captureGuarantee: 'fixed-commit' | 'captured-bytes'
  /** Digest only; never embeds provider configuration or credentials. */
  harnessConfigDigest?: string | null
  /** Worker-visible handoff is a copy; these IDs and digest bind its source snapshot. */
  handoff?: { sha256: string; capturedAt: ISODate; deliveryIds: Id[]; historyIds: Id[]; checkpointId: Id | null }
  boundAt: ISODate
}

export interface StoragePolicy {
  maxManagedBytes: number | null
  minFreeBytes: number
  defaultRunReserveBytes: number
  artifactPublishReserveBytes: number
  maxCacheBytes: number
  executionRetentionHours: number
  checkpointRetentionDays: number | null
}

export const DEFAULT_STORAGE_POLICY: Readonly<StoragePolicy> = Object.freeze({
  maxManagedBytes: null, minFreeBytes: 0, defaultRunReserveBytes: 0, artifactPublishReserveBytes: 0,
  maxCacheBytes: 0, executionRetentionHours: 0, checkpointRetentionDays: null,
})

export interface StorageStatus {
  policy: StoragePolicy
  managedBytes: number
  freeBytes: number
  reservedBytes: number
  activeReservations: number
  canDispatch: boolean
  diagnostic: string | null
}

/** Metadata-only observation; no worker or project contents are exposed. */
export interface StorageObservation {
  managedBytes: number
  freeBytes: number
  runBytes: Record<Id, number>
  observedAt: ISODate
}

export interface StorageAdmission {
  observation: StorageObservation
  requiredBytes: number
  sourceRef: string | null
  policyDigest: string
}

export interface StorageReservation {
  runId: Id
  generation: number
  bytes: number
  /** Remaining future allocation at the most recent preparation milestone. */
  remainingBytes: number
  executionBaseBytes: number
  createdAt: ISODate
  artifactReady: boolean
  published: boolean
}

/** Existing SQLite owns production reservations. Standalone workspace tests may use memory. */
export interface StorageReservationBackend {
  list(): StorageReservation[]
  acquire(runId: Id, bytes: number, observation: StorageObservation): StorageReservation
  materialized(runId: Id, remainingBytes: number, executionBaseBytes: number): void
  artifactReady(runId: Id): void
  assertCleanupAllowed(runId: Id): void
  release(runId: Id): void
}
export type IssueStatus =
  | 'queued' | 'blocked' | 'starting' | 'running' | 'needs_input'
  | 'awaiting_review' | 'accepted' | 'failed' | 'cancelled' | 'recovery_required'
export type RunStatus =
  | 'starting' | 'running' | 'needs_input' | 'cancelling'
  | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'recovery_required'
export interface Project {
  id: Id
  name: string
  kind: WorkspaceKind
  rootPath: string
  targetBranch: string | null
  verificationCommand: string | null
  /** Row version: CAS guard for edits, bumped on every successful update. */
  version: number
  /** Set while archived: no new issues, no dispatch. History is untouched. */
  archivedAt: ISODate | null
  createdAt: ISODate
}

export interface Profile {
  id: Id
  name: string
  avatarPresetId: string
  /** Harness that executes this Profile, e.g. "dsh-acp-0.1.7" or "aider-0.86". */
  harnessId: string
  /** JSON.stringify of the harness specific configuration. */
  configJson: string
  /** ACP mirror of configJson kept for dsh compatibility. */
  providerRef: string
  modelId: string
  reasoningEffort: string | null
  /** Config revision; bumps only when the execution configuration changes. */
  revision: number
  /** Row version: CAS guard for edits, bumped on every successful update. */
  version: number
  disabled: boolean
  createdAt: ISODate
}

export interface ProfileRevision {
  profileId: Id
  revision: number
  providerRef: string
  modelId: string
  reasoningEffort: string | null
  createdAt: ISODate
  harnessId?: string | null
  configJson?: string | null
}

export interface Dispatch {
  mode: 'require' | 'auto'
  profileId: Id | null
}

/** Attachment metadata on an Issue; bytes never leave the service data dir. */
export interface IssueAttachmentMeta {
  name: string
  size: number
  sha256: string
}

/** Wire form of an attachment: inline text or a file read at create time. */
export interface IssueAttachmentInput {
  name: string
  content?: string
  sourcePath?: string
}

/** A historical reference, not a scheduling dependency. Null pins an issue without a delivery. */
export interface IssueReference {
  issueId: Id
  deliveryId: Id | null
}

export interface Issue {
  id: Id
  projectId: Id
  title: string
  description: string
  acceptanceCriteria: string[]
  dispatch: Dispatch
  dependsOn: Id[]
  relatedIssues?: IssueReference[]
  /** Omitted on legacy clients; an empty list means unrestricted scope. */
  ownedPaths?: string[]
  readOnlyPaths?: string[]
  accessMode?: AccessMode
  attendance?: AttendanceMode
  isolationRequirement?: 'trusted-host' | 'full'
  /** Canonical read-only paths the worker may consult outside the workspace. */
  references?: string[]
  /** Copies materialized under the workspace .allmind-refs/ directory. */
  attachments?: IssueAttachmentMeta[]
  requesterRef: string
  clientRequestId: string | null
  status: IssueStatus
  version: number
  currentRunId: Id | null
  acceptedDeliveryId: Id | null
  /**
   * Set when the main agent reports the accepted delivery applied to the
   * project target. `revision` is the full commit SHA for git projects, null
   * for files projects. Null means not yet applied.
   */
  applied: { at: ISODate; revision: string | null } | null
  createdAt: ISODate
  updatedAt: ISODate
}

export interface Run {
  id: Id
  issueId: Id
  attempt: number
  status: RunStatus
  profileId: Id
  profileRevision: number
  providerRef: string
  modelId: string
  reasoningEffort: string | null
  sessionId: string | null
  workspacePath: string
  baseRef: string | null
  startedAt: ISODate | null
  endedAt: ISODate | null
  executionSnapshot?: ExecutionSnapshot | null
  inputBinding?: RunInputBinding | null
}

export interface FileChange {
  path: string
  kind: 'added' | 'modified' | 'deleted'
  size: number | null
  sha256: string | null
  binary: boolean
}

export interface Delivery {
  id: Id
  issueId: Id
  runId: Id
  profileId: Id
  profileRevision: number
  summary: string
  finalResponse: string | null
  files: FileChange[]
  evidence: Evidence[]
  manifestSha256: string
  createdAt: ISODate
}

export interface Evidence {
  kind: 'tool_result' | 'model_report' | 'verification' | 'lifecycle'
  label: string
  outcome: 'passed' | 'failed' | 'unknown'
  detail: string | null
}

export interface Evaluation {
  id: Id
  issueId: Id
  deliveryId: Id | null
  runId: Id
  profileId: Id
  profileRevision: number
  score: number
  comment: string
  revision: number
  active: boolean
  /** Actor id that recorded this revision; null on evaluations written before it was tracked. */
  evaluatorRef: string | null
  createdAt: ISODate
}

export interface IssueEvent {
  sequence: number
  projectId: Id
  issueId: Id | null
  runId: Id | null
  type: string
  data: unknown
  createdAt: ISODate
}

/** One normalized permission-request path with its ticket-scope classification. */
export interface PermissionContextPath {
  raw: string
  /** 'locations' | 'rawInput.<key>' | 'rawInput.<key>[i]' | 'rawInput.<key>[i].<key>' */
  source: string
  resolved: string
  /** '/'-separated path relative to the canonical workspace root; null outside. */
  relative: string | null
  scope: 'owned' | 'outside_owned' | 'read_only' | 'unrestricted' | 'outside_workspace' | 'run_tmp'
}

/**
 * Everything the main agent needs to answer an escalated permission request
 * without digging through raw transcript events.
 */
export interface PermissionContext {
  type: 'permission'
  issueId: Id
  runId: Id
  sessionId: string | null
  requestId: string
  toolCallId: string
  toolKind: string | null
  toolKindSource: 'client' | 'inferred' | 'unknown'
  /** Redacted request title; the tool's display name when the client sent one. */
  toolName: string | null
  /** Canonical run workspace root. */
  workingDirectory: string
  paths: PermissionContextPath[]
  pathStatus: 'resolved' | 'missing' | 'conflicting' | 'not_applicable'
  pathReason: string | null
  /** Redacted command text for execute requests, capped at 2000 chars. */
  command: string | null
  /** Content payload summary for write requests; preview is redacted, ≤400 chars. */
  writeSummary: { bytes: number | null; preview: string | null } | null
  ticketScope: {
    ownedPaths: string[]
    readOnlyPaths: string[]
    accessMode: AccessMode
    attendance: AttendanceMode
  }
  rule: { decision: 'escalate'; reason: string }
  options: Array<{ optionId: string; name: string; kind: string }>
  createdAt: ISODate
  expiresAt: ISODate
}

/** One run folded into the compact agent status views. */
export interface RunSummary {
  runId: Id
  attempt: number
  status: RunStatus
  profileId: Id
  profileRevision: number
  harnessId: string
  /** What the profile asked for; '' modelId means the client picks its default. */
  requested: { modelId: string; reasoningEffort: string | null }
  /** What the client reported back via run.route; not the provider's backend. */
  actual: {
    modelId: string
    wireValue: string
    reasoningEffort: string | null
    source: 'client_route'
  } | null
  executable: {
    path: string | null
    version: string | null
    versionSource: 'inspected' | 'cache' | 'process_facts' | null
  } | null
  sessionId: string | null
  startedAt: ISODate | null
  endedAt: ISODate | null
  lastEventAt: ISODate | null
  exit: { confirmed: boolean | null }
  /** Usage is never fabricated; kept null until providers report it. */
  usage: null
}

export interface Page<T> {
  items: T[]
  nextCursor: string | null
}

export interface ApiError {
  error: {
    code: string
    message: string
    details?: unknown
  }
}

export interface ApiSuccess<T> {
  data: T
}

export interface CreateIssueInput {
  projectId: Id
  title: string
  description: string
  acceptanceCriteria: string[]
  dispatch: Dispatch
  dependsOn?: Id[]
  /** An omitted deliveryId is resolved once to the accepted/latest delivery at creation. */
  relatedIssues?: Array<{ issueId: Id; deliveryId?: Id | null }>
  ownedPaths?: string[]
  readOnlyPaths?: string[]
  accessMode?: AccessMode
  attendance?: AttendanceMode
  /** `full` was removed; stored historical issues keep it readable. */
  isolationRequirement?: 'trusted-host'
  /** Absolute paths resolved and canonicalized by the application layer. */
  references?: string[]
  attachments?: IssueAttachmentInput[]
  requesterRef: string
  clientRequestId?: string
}

export interface CreateProfileInput {
  name: string
  avatarPresetId: string
  providerRef: string
  modelId: string
  reasoningEffort: string | null
  /** Defaults to the dsh ACP harness when omitted. */
  harnessId?: string
  /** Defaults to a mirror of the ACP fields when omitted; must be a JSON object. */
  configJson?: string
}

export interface CreateProjectInput {
  name: string
  kind: WorkspaceKind
  rootPath: string
  targetBranch?: string
  verificationCommand?: string
}

/** PATCH body for an existing project; `kind` can never change. */
export interface UpdateProjectInput {
  expectedVersion: number
  name?: string
  rootPath?: string
  targetBranch?: string | null
  verificationCommand?: string | null
}

export type ProjectTargetProblemCode = 'path_not_absolute' | 'path_missing' | 'not_directory'
  | 'data_dir_overlap' | 'target_overlap' | 'not_git_repository' | 'target_branch_missing' | 'branch_name_invalid'

export interface ProjectTargetProblem {
  code: ProjectTargetProblemCode
  message: string
}

export interface ProjectTargetGitInspection {
  isRepository: boolean
  currentBranch: string | null
  branches: string[]
  targetBranchExists: boolean | null
}

/** Read-only verdict for a candidate project target; create/update reject the first problem. */
export interface ProjectTargetInspection {
  ok: boolean
  rootPath: string
  exists: boolean
  isDirectory: boolean
  git: ProjectTargetGitInspection | null
  overlaps: Array<{ projectId: Id; name: string; rootPath: string }>
  dataDirOverlap: boolean
  problems: ProjectTargetProblem[]
}

export interface SchedulerSettings {
  version: number
  globalMaxActive: number
  profileLimits: Record<string, number>
  providerLimits: Record<string, number>
}

export interface EnvironmentBlock {
  code: string
  diagnostic: string
  createdAt: ISODate
}

export interface ProjectDispatchState {
  projectId: Id
  version: number
  paused: boolean
  environmentBlock: EnvironmentBlock | null
  activeRunCount: number
  drainComplete: boolean
}

export type DispatchReason = 'ready' | 'dependency' | 'paused' | 'environment' | 'global_capacity'
  | 'storage_capacity' | 'archived'
  | 'profile_capacity' | 'provider_capacity' | 'profile_unavailable' | 'scope_busy'
  | 'running' | 'needs_input' | 'review' | 'awaiting_applied' | 'complete' | 'failed' | 'cancelled' | 'recovery'

export interface DispatchDecision {
  issueId: Id
  issueTitle?: string
  profileId: Id | null
  reason: DispatchReason
  detail: string
}

export interface SchedulerSnapshot {
  settings: SchedulerSettings
  activeRunCount: number
  profileActiveCounts: Record<string, number>
  providerActiveCounts: Record<string, number>
  projects: ProjectDispatchState[]
  decisions: DispatchDecision[]
}

export interface UpdateIssuePlanInput {
  expectedIssueVersion: number
  dependsOn?: Id[]
  ownedPaths?: string[]
  readOnlyPaths?: string[]
  accessMode?: AccessMode
  attendance?: AttendanceMode
  /** `full` was removed; stored historical issues keep it readable. */
  isolationRequirement?: 'trusted-host'
}

/** An unfinished artifact. It cannot be accepted or applied as a Delivery. */
export interface RunCheckpoint {
  id: Id
  issueId: Id
  runId: Id
  baseRef: string | null
  manifestSha256: string
  files: FileChange[]
  reason: string
  createdAt: ISODate
}
