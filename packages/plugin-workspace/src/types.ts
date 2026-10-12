import type {
  FileChange,
  WorkspaceKind,
} from '@lachesis/contracts'
import type { StoragePolicy } from './ledger.ts'

export type { FileChange, WorkspaceKind }

export interface WorkspaceOptions {
  /** Absolute directory for worktrees, snapshots, immutable blobs, logs, and backups. */
  storeRoot: string
  /**
   * Worker directories. Defaults to a sibling `execution` directory of the artifact store,
   * never inside it.
   */
  executionRoot?: string
  /** Git executable. Default `git` (looked up on PATH; Windows also tries `.exe`). */
  gitBin?: string
  /** Partial policy overrides. Missing fields use the permissive phase-1 defaults. */
  storagePolicy?: Partial<StoragePolicy> | null
}

export interface WorkerStopProof {
  /**
   * Execution range has exited (from the ACP runtime). When provided it must be true.
   * Freeze refuses a missing proof — a boolean flag with no pid/confirm is not enough
   * unless `rangeExited` is explicitly true or `pid`/`confirm` is supplied.
   */
  rangeExited?: boolean
  /** Worker pid. Freeze sends signal 0 and refuses if the process is still alive. */
  pid?: number
  /** Extra stop check (session closed, handle.done settled, …). Must return true. */
  confirm?: () => Promise<boolean>
}

export interface PrepareRunInput {
  runId: string
  kind: WorkspaceKind
  /** Absolute project root (git work tree or ordinary directory). */
  projectRoot: string
  /** Git projects: local branch to pin. Null uses the project's current HEAD. */
  targetBranch: string | null
  /** Rework starts from the immutable accepted delivery in a fresh Run. */
  seedDeliveryId?: string
  /**
   * Claim-pinned git commit. Estimates and prepare use this commit instead of
   * resolving `targetBranch` again. `targetBranch` stays the branch name.
   */
  pinnedBaseRef?: string
}

export interface RunReservationQuery {
  kind: WorkspaceKind
  projectRoot: string
  targetBranch: string | null
  seedDeliveryId?: string
  pinnedBaseRef?: string
}

export interface RunReservationEstimate {
  requiredBytes: number
  sourceRef: string | null
}

export interface PreparedWorkspace {
  runId: string
  kind: WorkspaceKind
  workspacePath: string
  /** Git: pinned commit. Files: `files:<digest>` of the baseline tree. */
  baseRef: string | null
  targetBranch: string | null
  projectRoot: string
  baselinePath: string | null
  /** Content-addressed files baseline. Null for git runs and legacy directory baselines. */
  baselineId?: string | null
  /** `execution/<runId>`. Owns the sandbox box and its separate SDK temporary grant. */
  executionPath?: string
  homePath?: string
  tmpPath?: string
  outputPath?: string
}

export interface FreezeDeliveryInput {
  runId: string
  deliveryId: string
  worker: WorkerStopProof
}

export interface FilteredPath {
  path: string
  reason: 'ignored' | 'sensitive'
}

export interface FrozenManifest {
  deliveryId: string
  runId: string
  kind: WorkspaceKind
  baseRef: string | null
  /** Original project commit used to display cumulative Git rework changes. */
  originBaseRef?: string | null
  files: FileChange[]
  filtered: FilteredPath[]
  manifestSha256: string
  /** Git object created with commit-tree in the service repository. */
  gitCommit: string | null
  createdAt: string
  /** Best effort actually achieved. Absent on legacy manifests. */
  durability?: 'file-sync' | 'directory-sync'
}

export interface DeliveryFileBytes {
  file: FileChange
  bytes: Uint8Array
}

export interface CommandResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  truncated?: boolean
  omittedBytes?: number
  timedOut?: boolean
}
