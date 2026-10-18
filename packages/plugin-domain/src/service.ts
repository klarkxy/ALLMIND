import { resolveProfileConfig, parseHarnessObject, harnessText, harnessTextOrNull, hasHarnessConfig } from './profile-config.ts'
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite'
import type {
  CreateProfileInput,
  CreateProjectInput,
  Delivery,
  Evaluation,
  Evidence,
  FileChange,
  Id,
  ISODate,
  Issue,
  IssueEvent,
  IssueStatus,
  Page,
  Profile,
  ProfileRevision,
  Project,
  Run,
  RunStatus,
  RunCheckpoint,
  SchedulerSettings,
  ProjectDispatchState,
  DispatchDecision,
  DispatchReason,
  SchedulerSnapshot,
  UpdateIssuePlanInput,
  ExecutionSnapshot,
  RunInputBinding,
  StoragePolicy,
  StorageObservation,
  StorageAdmission,
  StorageReservation,
  StorageReservationBackend,
} from '@allmind/contracts'
import { DEFAULT_STORAGE_POLICY, getHarness, CLI_ADAPTER_VERSION, type AttendanceMode } from '@allmind/contracts'
import { DomainError, ErrorCode } from './errors.ts'
import { MIGRATION_V1, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5, MIGRATION_V6, MIGRATION_V7, MIGRATION_V8, MIGRATION_V9, DEFAULT_HARNESS_ID, SCHEMA_VERSION } from './schema.ts'
import { resolveIssueReferences } from './issue-references.ts'
import type {
  Actor,
  BindRunInput,
  Claim,
  ClaimOptions,
  DeliveryInput,
  DomainIssueInput,
  EvaluateInput,
  IdempotencyRef,
  IssueComment,
  IssueDetail,
  ListEventsFilter,
  ListIssuesFilter,
  OpenDomainOptions,
  PendingQuestion,
  PendingQuestionItem,
  ProfileHistoryEntry,
  RecoveredRun,
  RunDetail,
  StoredMessage,
} from './types.ts'
import {
  asInt,
  asIntOrNull,
  asText,
  asTextOrNull,
  makeCursor,
  newId,
  nowIso,
  parseAfter,
  parseCursor,
  parseJson,
  sha256Bytes,
  sha256Json,
  stableStringify,
} from './util.ts'

type Row = Record<string, SQLOutputValue>

const LIVE_ISSUE = new Set<IssueStatus>(['starting', 'running', 'needs_input'])
const TERMINAL_ISSUE = new Set<IssueStatus>(['accepted', 'failed', 'cancelled', 'recovery_required'])
const LIVE_RUN = new Set<RunStatus>(['starting', 'running', 'needs_input', 'cancelling'])
const TERMINAL_RUN = new Set<RunStatus>(['completed', 'failed', 'cancelled', 'interrupted', 'recovery_required'])
const DEFAULT_PAGE = 50
const OCCUPIED_RUN = "('starting','running','needs_input','cancelling','recovery_required')"

function assertRelativeFilePath(path: string): string {
  if (typeof path !== 'string' || !path || /[\0\\]/.test(path) || path.startsWith('/') ||
    /^[A-Za-z]:/.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new DomainError(ErrorCode.invalidInput, 'File paths must be normalized relative paths')
  }
  return path
}

function normalizeScope(paths: string[] | undefined): string[] {
  if (paths === undefined) return []
  if (!Array.isArray(paths)) throw new DomainError(ErrorCode.invalidInput, 'Scope must be a list of paths')
  const normalized = paths.map((path) => {
    if (typeof path !== 'string' || !path || path.includes('\\') || path.startsWith('/') ||
      /^[A-Za-z]:/.test(path) || /[\0*?\[\]{}]/.test(path)) {
      throw new DomainError(ErrorCode.invalidInput, 'Scope paths must be normalized relative paths')
    }
    const parts = path.endsWith('/') ? path.slice(0, -1).split('/') : path.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..')) {
      throw new DomainError(ErrorCode.invalidInput, 'Scope paths must be normalized relative paths')
    }
    return path
  })
  return [...new Set(normalized)]
}

function pathMatches(path: string, scope: string): boolean {
  if (process.platform === 'win32') { path = path.toLowerCase(); scope = scope.toLowerCase() }
  return scope.endsWith('/') ? path.startsWith(scope) : path === scope
}

function scopesOverlap(left: string, right: string): boolean {
  if (process.platform === 'win32') { left = left.toLowerCase(); right = right.toLowerCase() }
  return left === right || (left.endsWith('/') && right.startsWith(left)) ||
    (right.endsWith('/') && left.startsWith(right))
}

function requireOperator(actor: Actor, action: string): void {
  if (actor.kind === 'worker') {
    throw new DomainError(ErrorCode.forbidden, `Workers cannot ${action}`)
  }
}

export function hasDependencyCycle(edges: Map<string, readonly string[]>): boolean {
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true
    if (visited.has(id)) return false
    visiting.add(id)
    for (const next of edges.get(id) ?? []) {
      if (visit(next)) return true
    }
    visiting.delete(id)
    visited.add(id)
    return false
  }
  for (const id of edges.keys()) {
    if (visit(id)) return true
  }
  return false
}

export class DomainService {
  private readonly db: DatabaseSync
  private storageAdmissions: Map<Id, StorageAdmission> | null = null
  private executionPolicySupport: ((policy: { harnessId: string; attendance: AttendanceMode; accessMode: 'read-only' | 'workspace-write'; requireFull: boolean }) => string | null) | null = null

  private constructor(db: DatabaseSync) {
    this.db = db
  }

  static open(options: OpenDomainOptions): DomainService {
    const db = new DatabaseSync(options.databasePath, {
      timeout: options.busyTimeoutMs ?? 5000,
      enableForeignKeyConstraints: true,
    })
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    const service = new DomainService(db)
    try {
      service.tx(() => {
        service.migrate()
        service.assertApplicationsResolved()
      })
      if (options.recoverInterrupted !== false) service.recoverInterrupted()
      return service
    } catch (error) {
      db.close()
      throw error
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close()
  }

  schemaVersion(): number {
    const row = this.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()
    return asInt(row?.version)
  }

  createProject(actor: Actor, input: CreateProjectInput, idempotency?: IdempotencyRef): Project {
    requireOperator(actor, 'create projects')
    this.assertWorkspaceKind(input.kind)
    if (!input.name.trim()) throw new DomainError(ErrorCode.invalidInput, 'Project name is required')
    if (!input.rootPath.trim()) throw new DomainError(ErrorCode.invalidInput, 'Project rootPath is required')
    const insert = () => this.tx(() => {
      const project: Project = {
        id: newId(),
        name: input.name.trim(),
        kind: input.kind,
        rootPath: input.rootPath,
        targetBranch: input.targetBranch ?? null,
        verificationCommand: input.verificationCommand ?? null,
        version: 1,
        archivedAt: null,
        createdAt: nowIso(),
      }
      this.db.prepare(
        `INSERT INTO projects (id, name, kind, root_path, target_branch, verification_command, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        project.id,
        project.name,
        project.kind,
        project.rootPath,
        project.targetBranch,
        project.verificationCommand,
        project.createdAt,
      )
      this.db.prepare('INSERT INTO project_dispatch (project_id, version, paused) VALUES (?, 1, 0)').run(project.id)
      this.emit(project.id, null, null, 'project.created', { name: project.name })
      return project
    })
    return idempotency ? this.withIdempotency(actor, '', 'project.create', idempotency, insert) : insert()
  }

  getProject(id: Id): Project {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id)
    if (!row) throw new DomainError(ErrorCode.notFound, 'Project not found')
    return this.mapProject(row)
  }

  listProjects(): Page<Project> {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at ASC, id ASC').all()
    return { items: rows.map((row) => this.mapProject(row)), nextCursor: null }
  }

  getSchedulerSettings(): SchedulerSettings {
    const row = this.db.prepare('SELECT * FROM scheduler_settings WHERE id = 1').get()!
    return { version: asInt(row.version), globalMaxActive: asInt(row.global_max_active),
      profileLimits: parseJson<Record<string, number>>(row.profile_limits),
      providerLimits: parseJson<Record<string, number>>(row.provider_limits) }
  }

  updateSchedulerSettings(actor: Actor, input: Omit<SchedulerSettings, 'version'> & { expectedVersion: number }): SchedulerSettings {
    requireOperator(actor, 'change scheduler settings')
    const validLimit = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0
    if (!validLimit(input.globalMaxActive) || !Number.isSafeInteger(input.expectedVersion) ||
      !input.profileLimits || !input.providerLimits || Array.isArray(input.profileLimits) || Array.isArray(input.providerLimits)) {
      throw new DomainError(ErrorCode.invalidInput, 'Invalid scheduler settings')
    }
    for (const [profileId, limit] of Object.entries(input.profileLimits)) {
      try {
        this.getProfile(profileId)
      } catch (error) {
        if (error instanceof DomainError && error.code === ErrorCode.notFound) {
          throw new DomainError(ErrorCode.invalidReference, 'Profile limit refers to an unknown profile', { profileId })
        }
        throw error
      }
      if (!validLimit(limit)) throw new DomainError(ErrorCode.invalidInput, 'Profile limit must be positive')
    }
    for (const [provider, limit] of Object.entries(input.providerLimits)) {
      if (!provider.trim() || !validLimit(limit)) throw new DomainError(ErrorCode.invalidInput, 'Provider limit must be positive')
    }
    return this.tx(() => {
      const current = this.getSchedulerSettings()
      if (current.version !== input.expectedVersion) throw new DomainError(ErrorCode.versionConflict, 'Scheduler version is stale')
      this.db.prepare(`UPDATE scheduler_settings SET version = version + 1, global_max_active = ?,
        profile_limits = ?, provider_limits = ? WHERE id = 1`).run(input.globalMaxActive,
        JSON.stringify(input.profileLimits), JSON.stringify(input.providerLimits))
      return this.getSchedulerSettings()
    })
  }

  getProjectDispatchState(projectId: Id): ProjectDispatchState {
    this.getProject(projectId)
    const row = this.db.prepare('SELECT * FROM project_dispatch WHERE project_id = ?').get(projectId)!
    const activeRunCount = asInt(this.db.prepare(`SELECT COUNT(*) AS count FROM runs r JOIN issues i ON i.id = r.issue_id
      WHERE i.project_id = ? AND r.status IN ${OCCUPIED_RUN}`).get(projectId)?.count)
    return { projectId, version: asInt(row.version), paused: asInt(row.paused) === 1,
      environmentBlock: row.environment_code === null ? null : { code: asText(row.environment_code),
        diagnostic: asText(row.environment_diagnostic), createdAt: asText(row.environment_created_at) },
      activeRunCount, drainComplete: activeRunCount === 0 }
  }

  setProjectPaused(actor: Actor, projectId: Id, paused: boolean, expectedVersion: number): ProjectDispatchState {
    requireOperator(actor, 'pause projects')
    if (typeof paused !== 'boolean') throw new DomainError(ErrorCode.invalidInput, 'paused must be boolean')
    return this.tx(() => {
      const current = this.getProjectDispatchState(projectId)
      if (current.version !== expectedVersion) throw new DomainError(ErrorCode.versionConflict, 'Project dispatch version is stale')
      this.db.prepare('UPDATE project_dispatch SET paused = ?, version = version + 1 WHERE project_id = ?').run(paused ? 1 : 0, projectId)
      this.emit(projectId, null, null, 'project.dispatch_updated', { paused })
      return this.getProjectDispatchState(projectId)
    })
  }

  blockProjectEnvironment(actor: Actor, projectId: Id, code: string, diagnostic: string): ProjectDispatchState {
    if (actor.kind !== 'worker') throw new DomainError(ErrorCode.forbidden, 'Only the supervisor may block an environment')
    if (!code.trim() || !diagnostic.trim()) throw new DomainError(ErrorCode.invalidInput, 'Environment diagnosis is required')
    return this.tx(() => {
      this.getProject(projectId)
      this.db.prepare(`UPDATE project_dispatch SET environment_code = ?, environment_diagnostic = ?,
        environment_created_at = ?, version = version + 1 WHERE project_id = ?`).run(code, diagnostic, nowIso(), projectId)
      this.emit(projectId, null, null, 'project.environment_blocked', { code, diagnostic })
      return this.getProjectDispatchState(projectId)
    })
  }

  clearProjectEnvironment(actor: Actor, projectId: Id, expectedVersion: number): ProjectDispatchState {
    if (actor.kind !== 'worker') throw new DomainError(ErrorCode.forbidden, 'Only the supervisor may clear an environment')
    return this.tx(() => {
      const current = this.getProjectDispatchState(projectId)
      if (current.version !== expectedVersion) throw new DomainError(ErrorCode.versionConflict, 'Project dispatch version is stale')
      this.db.prepare(`UPDATE project_dispatch SET environment_code = NULL, environment_diagnostic = NULL,
        environment_created_at = NULL, version = version + 1 WHERE project_id = ?`).run(projectId)
      this.emit(projectId, null, null, 'project.environment_cleared', {})
      return this.getProjectDispatchState(projectId)
    })
  }

  private projectActiveCount(projectId: Id): number {
    return asInt(this.db.prepare(`SELECT COUNT(*) AS count FROM runs r JOIN issues i ON i.id = r.issue_id
      WHERE i.project_id = ? AND (r.status IN ${OCCUPIED_RUN} OR i.status IN ('starting','running','needs_input'))`).get(projectId)?.count)
  }

  /** Per-status issue counts for a project, for management views. */
  issueStatusCounts(projectId: Id): Record<IssueStatus, number> {
    this.getProject(projectId)
    const counts: Partial<Record<IssueStatus, number>> = {}
    for (const row of this.db.prepare('SELECT status, COUNT(*) AS count FROM issues WHERE project_id = ? GROUP BY status').all(projectId)) {
      counts[asText(row.status) as IssueStatus] = asInt(row.count)
    }
    return counts as Record<IssueStatus, number>
  }

  profileActiveRunCount(profileId: Id): number {
    this.getProfile(profileId)
    return asInt(this.db.prepare(`SELECT COUNT(*) AS count FROM runs WHERE profile_id = ? AND status IN ${OCCUPIED_RUN}`).get(profileId)?.count)
  }

  updateProject(
    actor: Actor,
    id: Id,
    patch: { name?: string; rootPath?: string; targetBranch?: string | null; verificationCommand?: string | null; kind?: unknown },
    expectedVersion: number,
  ): Project {
    requireOperator(actor, 'update projects')
    if ('kind' in patch) {
      throw new DomainError(ErrorCode.invalidInput, 'Project kind cannot change; register a new project')
    }
    if (!Number.isSafeInteger(expectedVersion)) throw new DomainError(ErrorCode.invalidInput, 'An expected project version is required')
    return this.tx(() => {
      const current = this.getProject(id)
      if (current.version !== expectedVersion) {
        throw new DomainError(ErrorCode.versionConflict, 'Project version is stale', { expected: expectedVersion, actual: current.version })
      }
      const next = {
        name: patch.name !== undefined ? patch.name.trim() : current.name,
        rootPath: patch.rootPath !== undefined ? patch.rootPath.trim() : current.rootPath,
        targetBranch: patch.targetBranch === undefined ? current.targetBranch : patch.targetBranch,
        verificationCommand: patch.verificationCommand === undefined ? current.verificationCommand : patch.verificationCommand,
      }
      if (!next.name) throw new DomainError(ErrorCode.invalidInput, 'Project name is required')
      if (!next.rootPath) throw new DomainError(ErrorCode.invalidInput, 'Project rootPath is required')
      if (next.targetBranch !== null && !next.targetBranch.trim()) {
        throw new DomainError(ErrorCode.invalidInput, 'Project targetBranch must not be empty')
      }
      if (next.verificationCommand !== null && !next.verificationCommand.trim()) {
        throw new DomainError(ErrorCode.invalidInput, 'Project verificationCommand must not be empty')
      }
      const changed: string[] = []
      for (const key of ['name', 'rootPath', 'targetBranch', 'verificationCommand'] as const) {
        if (next[key] !== current[key]) changed.push(key)
      }
      if (changed.includes('rootPath') || changed.includes('targetBranch')) {
        const activeRunCount = this.projectActiveCount(id)
        if (activeRunCount > 0) {
          throw new DomainError(ErrorCode.projectBusy, 'Project has live runs; change the target after they finish', { activeRunCount })
        }
      }
      const result = this.db.prepare(
        `UPDATE projects SET name = ?, root_path = ?, target_branch = ?, verification_command = ?, version = version + 1
         WHERE id = ? AND version = ?`,
      ).run(next.name, next.rootPath, next.targetBranch, next.verificationCommand, id, current.version)
      if (Number(result.changes) === 0) {
        throw new DomainError(ErrorCode.versionConflict, 'Project version is stale', { expected: expectedVersion })
      }
      this.emit(id, null, null, 'project.updated', { changed })
      return this.getProject(id)
    })
  }

  setProjectArchived(actor: Actor, id: Id, archived: boolean, expectedVersion: number): Project {
    requireOperator(actor, 'archive projects')
    if (typeof archived !== 'boolean') throw new DomainError(ErrorCode.invalidInput, 'archived must be boolean')
    return this.tx(() => {
      const current = this.getProject(id)
      if (current.version !== expectedVersion) {
        throw new DomainError(ErrorCode.versionConflict, 'Project version is stale', { expected: expectedVersion, actual: current.version })
      }
      if (archived && current.archivedAt === null) {
        const activeRunCount = this.projectActiveCount(id)
        if (activeRunCount > 0) {
          throw new DomainError(ErrorCode.projectBusy, 'Project has live runs; archive it after they finish', { activeRunCount })
        }
        this.db.prepare('UPDATE projects SET archived_at = ?, version = version + 1 WHERE id = ?').run(nowIso(), id)
        this.emit(id, null, null, 'project.archived', {})
      } else if (!archived && current.archivedAt !== null) {
        this.db.prepare('UPDATE projects SET archived_at = NULL, version = version + 1 WHERE id = ?').run(id)
        this.emit(id, null, null, 'project.unarchived', {})
      } else {
        this.db.prepare('UPDATE projects SET version = version + 1 WHERE id = ?').run(id)
      }
      return this.getProject(id)
    })
  }

  createProfile(actor: Actor, input: CreateProfileInput, idempotency?: IdempotencyRef): Profile {
    requireOperator(actor, 'create profiles')
    this.assertProfileInput(input)
    const config = resolveProfileConfig({
      ...(input.harnessId !== undefined ? { harnessId: input.harnessId } : {}),
      ...(input.configJson !== undefined ? { configJson: input.configJson } : {}),
      ...(input.providerRef !== undefined ? { providerRef: input.providerRef } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    }, null)
    const insert = () => this.tx(() => {
      const createdAt = nowIso()
      const profile: Profile = {
        id: newId(),
        name: input.name.trim(),
        avatarPresetId: input.avatarPresetId,
        harnessId: config.harnessId,
        configJson: config.configJson,
        providerRef: config.providerRef,
        modelId: config.modelId,
        reasoningEffort: config.reasoningEffort,
        revision: 1,
        version: 1,
        disabled: false,
        createdAt,
      }
      this.db.prepare(
        `INSERT INTO profiles (id, name, avatar_preset_id, harness_id, config_json,
           provider_ref, model_id, reasoning_effort, revision, disabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
      ).run(
        profile.id,
        profile.name,
        profile.avatarPresetId,
        profile.harnessId,
        profile.configJson,
        profile.providerRef,
        profile.modelId,
        profile.reasoningEffort,
        createdAt,
      )
      this.db.prepare(
        `INSERT INTO profile_revisions (profile_id, revision, provider_ref, model_id, reasoning_effort, created_at, harness_id, config_json)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
      ).run(profile.id, profile.providerRef, profile.modelId, profile.reasoningEffort, createdAt, profile.harnessId, profile.configJson)
      return profile
    })
    return idempotency ? this.withIdempotency(actor, '', 'profile.create', idempotency, insert) : insert()
  }

  /** Duplicate a profile under a new name; idempotent under the caller's key. */
  copyProfile(actor: Actor, sourceId: Id, name: string, idempotency?: IdempotencyRef): Profile {
    requireOperator(actor, 'copy profiles')
    const source = this.getProfile(sourceId)
    const copy = () => this.createProfile(actor, {
      name,
      avatarPresetId: source.avatarPresetId,
      harnessId: source.harnessId,
      configJson: source.configJson,
      providerRef: source.providerRef,
      modelId: source.modelId,
      reasoningEffort: source.reasoningEffort,
    })
    return idempotency ? this.withIdempotency(actor, '', 'profile.copy', idempotency, copy) : copy()
  }

  getProfile(id: Id): Profile {
    const row = this.db.prepare('SELECT * FROM profiles WHERE id = ?').get(id)
    if (!row) throw new DomainError(ErrorCode.notFound, 'Profile not found')
    return this.mapProfile(row)
  }

  listProfiles(): Page<Profile> {
    const rows = this.db.prepare('SELECT * FROM profiles ORDER BY created_at ASC, id ASC').all()
    return { items: rows.map((row) => this.mapProfile(row)), nextCursor: null }
  }

  updateProfile(
    actor: Actor,
    id: Id,
    patch: Partial<CreateProfileInput> & { disabled?: boolean },
    expected: { version?: number; revision?: number },
  ): Profile {
    requireOperator(actor, 'update profiles')
    if (expected.version === undefined && expected.revision === undefined) {
      throw new DomainError(ErrorCode.invalidInput, 'An expected version or revision is required')
    }
    return this.tx(() => {
      const current = this.getProfile(id)
      if (expected.version !== undefined && current.version !== expected.version) {
        throw new DomainError(ErrorCode.versionConflict, 'Profile version is stale', {
          expectedVersion: expected.version,
          actualVersion: current.version,
        })
      }
      if (expected.revision !== undefined && current.revision !== expected.revision) {
        throw new DomainError(ErrorCode.versionConflict, 'Profile revision is stale', {
          expectedRevision: expected.revision,
          actual: current.revision,
        })
      }
      const config = resolveProfileConfig({
        ...(patch.harnessId !== undefined ? { harnessId: patch.harnessId } : {}),
        ...(patch.configJson !== undefined ? { configJson: patch.configJson } : {}),
        ...(patch.providerRef !== undefined ? { providerRef: patch.providerRef } : {}),
        ...(patch.modelId !== undefined ? { modelId: patch.modelId } : {}),
        ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
      }, current)
      const next = {
        name: patch.name !== undefined ? patch.name.trim() : current.name,
        avatarPresetId: patch.avatarPresetId ?? current.avatarPresetId,
        providerRef: config.providerRef,
        modelId: config.modelId,
        reasoningEffort: config.reasoningEffort,
        disabled: patch.disabled ?? current.disabled,
      }
      if (!next.name) throw new DomainError(ErrorCode.invalidInput, 'Profile name is required')
      if (!next.avatarPresetId) {
        throw new DomainError(ErrorCode.invalidInput, 'Profile configuration is incomplete')
      }
      if (next.disabled && !current.disabled) {
        const pending = this.db.prepare(
          `SELECT id FROM issues
           WHERE dispatch_mode = 'require' AND dispatch_profile_id = ? AND status IN ('queued', 'blocked')
           LIMIT 1`,
        ).get(id)
        if (pending) {
          throw new DomainError(ErrorCode.conflict, 'Resolve or cancel required issues before disabling this Profile', {
            issueId: asText(pending.id),
          })
        }
      }
      const configChanged =
        config.harnessId !== current.harnessId ||
        next.providerRef !== current.providerRef ||
        next.modelId !== current.modelId ||
        next.reasoningEffort !== current.reasoningEffort ||
        stableStringify(parseHarnessObject(config.configJson)) !== stableStringify(parseHarnessObject(current.configJson))
      const revision = configChanged ? current.revision + 1 : current.revision
      const createdAt = nowIso()
      const result = this.db.prepare(
        `UPDATE profiles
         SET name = ?, avatar_preset_id = ?, harness_id = ?, config_json = ?, provider_ref = ?, model_id = ?,
             reasoning_effort = ?, revision = ?, disabled = ?, version = version + 1
         WHERE id = ? AND version = ?`,
      ).run(
        next.name,
        next.avatarPresetId,
        config.harnessId,
        config.configJson,
        next.providerRef,
        next.modelId,
        next.reasoningEffort,
        revision,
        next.disabled ? 1 : 0,
        id,
        current.version,
      )
      if (Number(result.changes) === 0) {
        throw new DomainError(ErrorCode.versionConflict, 'Profile version is stale')
      }
      if (configChanged) {
        this.db.prepare(
          `INSERT INTO profile_revisions (profile_id, revision, provider_ref, model_id, reasoning_effort, created_at, harness_id, config_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, revision, next.providerRef, next.modelId, next.reasoningEffort, createdAt, config.harnessId, config.configJson)
      }
      return this.getProfile(id)
    })
  }

  listProfileRevisions(id: Id): ProfileRevision[] {
    this.getProfile(id)
    return this.db.prepare('SELECT * FROM profile_revisions WHERE profile_id = ? ORDER BY revision ASC').all(id).map((row) => ({
      profileId: asText(row.profile_id),
      harnessId: asTextOrNull(row.harness_id),
      configJson: asTextOrNull(row.config_json),
      revision: asInt(row.revision),
      providerRef: asText(row.provider_ref),
      modelId: asText(row.model_id),
      reasoningEffort: asTextOrNull(row.reasoning_effort),
      createdAt: asText(row.created_at),
    }))
  }

  listProfileHistory(id: Id): ProfileHistoryEntry[] {
    const revisions = this.listProfileRevisions(id)
    const evals = this.db.prepare(
      'SELECT issue_id, profile_revision, score FROM evaluations WHERE profile_id = ? AND active = 1',
    ).all(id)
    const byRevision = new Map<number, { scores: number[]; issueIds: string[] }>()
    for (const row of evals) {
      const revision = asInt(row.profile_revision)
      const bucket = byRevision.get(revision) ?? { scores: [], issueIds: [] }
      bucket.scores.push(asInt(row.score))
      bucket.issueIds.push(asText(row.issue_id))
      byRevision.set(revision, bucket)
    }
    return revisions.map((revision) => {
      const bucket = byRevision.get(revision.revision)
      const evaluatedCount = bucket?.scores.length ?? 0
      return {
        revision: revision.revision,
        averageScore: evaluatedCount > 0
          ? bucket!.scores.reduce((sum, score) => sum + score, 0) / evaluatedCount
          : null,
        evaluatedCount,
        issueIds: bucket?.issueIds ?? [],
      }
    })
  }

  createIssue(actor: Actor, input: DomainIssueInput, idempotency: IdempotencyRef): Issue {
    requireOperator(actor, 'create issues')
    this.assertIssueInput(input)
    this.assertExecutionPolicy(input)
    return this.withIdempotency(actor, input.projectId, 'issue.create', idempotency, () => {
      const project = this.getProject(input.projectId)
      if (project.archivedAt !== null) {
        throw new DomainError(ErrorCode.projectArchived, 'Project is archived', { projectId: project.id })
      }
      const dependsOn = [...new Set(input.dependsOn ?? [])]
      const relatedIssues = resolveIssueReferences(this, project.id, input.relatedIssues)
      const ownedPaths = normalizeScope(input.ownedPaths)
      const readOnlyPaths = normalizeScope(input.readOnlyPaths)
      if (input.dispatch.mode === 'require') {
        if (!input.dispatch.profileId) throw new DomainError(ErrorCode.invalidInput, 'require dispatch needs a profileId')
        this.assertRequiredProfileEnabled(input.dispatch.profileId)
      } else if (input.dispatch.profileId) {
        this.getProfile(input.dispatch.profileId)
      }
      for (const depId of dependsOn) {
        const dep = this.maybeIssue(depId)
        if (!dep) throw new DomainError(ErrorCode.notFound, 'Dependency issue not found', { dependsOn: depId })
        if (dep.projectId !== project.id) {
          throw new DomainError(ErrorCode.invalidInput, 'Dependencies must belong to the same project')
        }
      }
      const createdAt = nowIso()
      const status: IssueStatus = this.dependenciesSatisfied(dependsOn) ? 'queued' : 'blocked'
      const issueId = newId()
      this.assertAcyclic(issueId, dependsOn)
      const issue: Issue = {
        id: issueId,
        projectId: project.id,
        title: input.title.trim(),
        description: input.description,
        acceptanceCriteria: [...input.acceptanceCriteria],
        dispatch: { mode: input.dispatch.mode, profileId: input.dispatch.profileId ?? null },
        dependsOn,
        relatedIssues,
        ownedPaths,
        readOnlyPaths,
        accessMode: input.accessMode ?? 'workspace-write',
        attendance: input.attendance ?? 'manual',
        isolationRequirement: input.isolationRequirement ?? 'trusted-host',
        references: [...new Set(input.references ?? [])],
        requesterRef: input.requesterRef,
        clientRequestId: input.clientRequestId ?? null,
        status,
        version: 1,
        currentRunId: null,
        acceptedDeliveryId: null,
        applied: null,
        createdAt,
        updatedAt: createdAt,
      }
      try {
        this.db.prepare(
          `INSERT INTO issues (
            id, project_id, title, description, acceptance_criteria, dispatch_mode, dispatch_profile_id,
            requester_ref, client_request_id, status, version, generation, current_run_id, accepted_delivery_id,
            created_at, updated_at, owned_paths, read_only_paths, access_mode, attendance, isolation_requirement,
            references_json, related_issues_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          issue.id,
          issue.projectId,
          issue.title,
          issue.description,
          JSON.stringify(issue.acceptanceCriteria),
          issue.dispatch.mode,
          issue.dispatch.profileId,
          issue.requesterRef,
          issue.clientRequestId,
          issue.status,
          createdAt,
          createdAt,
          JSON.stringify(ownedPaths),
          JSON.stringify(readOnlyPaths),
          issue.accessMode!,
          issue.attendance!,
          issue.isolationRequirement!,
          JSON.stringify(issue.references),
          JSON.stringify(relatedIssues),
        )
      } catch (error) {
        if (isUniqueViolation(error) && issue.clientRequestId) {
          const existing = this.db.prepare(
            'SELECT * FROM issues WHERE project_id = ? AND requester_ref = ? AND client_request_id = ?',
          ).get(issue.projectId, issue.requesterRef, issue.clientRequestId)
          if (existing) return this.mapIssue(existing)
          throw new DomainError(ErrorCode.conflict, 'Duplicate clientRequestId')
        }
        throw error
      }
      for (const depId of dependsOn) {
        this.db.prepare('INSERT INTO issue_dependencies (issue_id, depends_on) VALUES (?, ?)').run(issue.id, depId)
      }
      const insertAttachment = this.db.prepare(
        'INSERT INTO issue_attachments (issue_id, name, size, sha256, bytes) VALUES (?, ?, ?, ?, ?)')
      for (const attachment of input.attachments ?? []) {
        insertAttachment.run(issue.id, attachment.name, attachment.bytes.length,
          sha256Bytes(attachment.bytes), attachment.bytes)
      }
      this.emit(issue.projectId, issue.id, null, 'issue.created', { status: issue.status, title: issue.title })
      return this.getIssue(issue.id)
    })
  }

  getIssue(id: Id): Issue {
    const row = this.db.prepare('SELECT * FROM issues WHERE id = ?').get(id)
    if (!row) throw new DomainError(ErrorCode.notFound, 'Issue not found')
    return this.mapIssue(row)
  }

  updateIssuePlan(actor: Actor, issueId: Id, input: UpdateIssuePlanInput): Issue {
    requireOperator(actor, 'edit issue plans')
    return this.tx(() => {
      const issue = this.requireIssueVersion(issueId, input.expectedIssueVersion)
      if (issue.status !== 'queued' && issue.status !== 'blocked') throw new DomainError(ErrorCode.conflict, 'Only unstarted issues may be replanned')
      if (this.listRuns(issueId).length > 0) throw new DomainError(ErrorCode.conflict, 'Issue already has Run history')
      const dependsOn = input.dependsOn === undefined ? issue.dependsOn : [...new Set(input.dependsOn)]
      const ownedPaths = input.ownedPaths === undefined ? issue.ownedPaths ?? [] : normalizeScope(input.ownedPaths)
      const readOnlyPaths = input.readOnlyPaths === undefined ? issue.readOnlyPaths ?? [] : normalizeScope(input.readOnlyPaths)
      this.assertExecutionPolicy(input)
      for (const depId of dependsOn) {
        const dep = this.maybeIssue(depId)
        if (!dep) throw new DomainError(ErrorCode.notFound, 'Dependency issue not found', { dependsOn: depId })
        if (dep.projectId !== issue.projectId) throw new DomainError(ErrorCode.invalidInput, 'Dependencies must belong to the same project')
      }
      this.assertAcyclic(issueId, dependsOn)
      const status = this.dependenciesSatisfied(dependsOn) ? 'queued' : 'blocked'
      this.db.prepare('DELETE FROM issue_dependencies WHERE issue_id = ?').run(issueId)
      for (const depId of dependsOn) this.db.prepare('INSERT INTO issue_dependencies (issue_id, depends_on) VALUES (?, ?)').run(issueId, depId)
      this.db.prepare(`UPDATE issues SET owned_paths = ?, read_only_paths = ?, status = ?, access_mode = ?, attendance = ?,
        isolation_requirement = ?, version = version + 1, updated_at = ? WHERE id = ?`).run(JSON.stringify(ownedPaths),
          JSON.stringify(readOnlyPaths), status, input.accessMode ?? issue.accessMode!, input.attendance ?? issue.attendance!,
          input.isolationRequirement ?? issue.isolationRequirement!, nowIso(), issueId)
      this.emit(issue.projectId, issue.id, null, 'issue.plan_updated', { dependsOn, ownedPaths, readOnlyPaths })
      return this.getIssue(issueId)
    })
  }

  getIssueDetail(id: Id): IssueDetail {
    const issue = this.getIssue(id)
    return {
      issue,
      runs: this.listRuns(id),
      deliveries: this.listDeliveries(id),
      evaluation: this.getActiveEvaluation(id),
      questions: this.listPendingQuestions(id),
      comments: this.listComments(id),
      checkpoints: this.listCheckpoints(id),
    }
  }

  listIssues(filter: ListIssuesFilter = {}): Page<Issue> {
    const limit = clampLimit(filter.limit)
    const params: SQLInputValue[] = []
    let sql = 'SELECT * FROM issues WHERE 1 = 1'
    if (filter.projectId) {
      sql += ' AND project_id = ?'
      params.push(filter.projectId)
    }
    if (filter.status) {
      sql += ' AND status = ?'
      params.push(filter.status)
    }
    if (filter.query) {
      // Literal substring search: user text is never interpreted as LIKE wildcards.
      sql += ` AND (instr(lower(title), lower(?)) > 0 OR instr(lower(description), lower(?)) > 0
        OR instr(lower(owned_paths), lower(?)) > 0 OR id = ?
        OR EXISTS (SELECT 1 FROM deliveries d WHERE d.issue_id = issues.id
          AND (instr(lower(d.summary), lower(?)) > 0 OR instr(lower(d.files), lower(?)) > 0)))`
      params.push(filter.query, filter.query, filter.query, filter.query, filter.query, filter.query)
    }
    if (filter.cursor) {
      let cursor: { createdAt: string; id: string }
      try {
        cursor = parseCursor(filter.cursor)
      } catch {
        throw new DomainError(ErrorCode.invalidInput, 'Invalid issue cursor')
      }
      sql += ' AND (created_at < ? OR (created_at = ? AND id < ?))'
      params.push(cursor.createdAt, cursor.createdAt, cursor.id)
    }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'
    params.push(limit + 1)
    const rows = this.db.prepare(sql).all(...params)
    const extra = rows.length > limit
    const items = (extra ? rows.slice(0, limit) : rows).map((row) => this.mapIssue(row))
    const last = items[items.length - 1]
    return { items, nextCursor: extra && last ? makeCursor(last.createdAt, last.id) : null }
  }

  addIssueComment(actor: Actor, issueId: Id, text: string, idempotency?: IdempotencyRef): IssueComment {
    requireOperator(actor, 'comment on issues')
    const trimmed = text.trim()
    if (!trimmed) throw new DomainError(ErrorCode.invalidInput, 'Comment text is required')
    const issue = this.getIssue(issueId)
    const create = () => {
      const comment: IssueComment = {
        id: newId(),
        issueId,
        text: trimmed,
        author: actor.id,
        createdAt: nowIso(),
        delivered: false,
      }
      this.db.prepare(
        'INSERT INTO comments (id, issue_id, text, author, delivered, created_at) VALUES (?, ?, ?, ?, 0, ?)',
      ).run(comment.id, issueId, trimmed, actor.id, comment.createdAt)
      this.emit(issue.projectId, issueId, issue.currentRunId, 'issue.commented', { commentId: comment.id })
      return comment
    }
    return idempotency
      ? this.withIdempotency(actor, issue.projectId, 'issue.comment', idempotency, create)
      : this.tx(create)
  }

  markCommentDelivered(commentId: Id): IssueComment {
    const row = this.db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId)
    if (!row) throw new DomainError(ErrorCode.notFound, 'Comment not found')
    this.db.prepare('UPDATE comments SET delivered = 1 WHERE id = ?').run(commentId)
    return this.mapComment(this.db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId)!)
  }

  listComments(issueId: Id): IssueComment[] {
    return this.db.prepare('SELECT * FROM comments WHERE issue_id = ? ORDER BY created_at ASC, id ASC').all(issueId).map((row) => this.mapComment(row))
  }

  getReworkSourceDelivery(issueId: Id): Id | null {
    this.getIssue(issueId)
    const row = this.db.prepare(
      `SELECT type, data FROM events WHERE issue_id = ? AND type IN ('issue.reworked','issue.checkpoint_resumed') ORDER BY sequence DESC LIMIT 1`,
    ).get(issueId)
    if (!row) return null
    const data = parseJson<{ deliveryId?: unknown; checkpointId?: unknown }>(row.data)
    if (asText(row.type) === 'issue.checkpoint_resumed') return typeof data.checkpointId === 'string' ? data.checkpointId : null
    return typeof data.deliveryId === 'string' ? data.deliveryId : null
  }

  cancelIssue(actor: Actor, issueId: Id, expectedIssueVersion: number): Issue {
    requireOperator(actor, 'cancel issues')
    return this.tx(() => {
      const issue = this.requireIssueVersion(issueId, expectedIssueVersion)
      if (TERMINAL_ISSUE.has(issue.status)) {
        throw new DomainError(ErrorCode.conflict, 'Issue is already terminal')
      }
      const now = nowIso()
      this.advanceIssue(issue.id, 'cancelled', now)
      this.db.prepare('UPDATE issues SET accepted_delivery_id = accepted_delivery_id WHERE id = ?').run(issue.id)
      if (issue.currentRunId) {
        const run = this.getRun(issue.currentRunId).run
        if (LIVE_RUN.has(run.status)) {
          if (!this.hasConfirmedRunExit(run.id)) throw new DomainError(ErrorCode.conflict, 'Run process exit is unconfirmed')
          this.db.prepare(
            `UPDATE runs SET status = 'cancelled', ended_at = ? WHERE id = ? AND status IN ('starting','running','needs_input','cancelling')`,
          ).run(now, run.id)
          this.emit(issue.projectId, issue.id, run.id, 'run.cancelled', { reason: 'issue_cancelled' })
        }
      }
      this.emit(issue.projectId, issue.id, issue.currentRunId, 'issue.cancelled', {})
      return this.getIssue(issue.id)
    })
  }

  retryIssue(actor: Actor, issueId: Id, expectedIssueVersion: number): Issue {
    requireOperator(actor, 'retry issues')
    return this.tx(() => {
      const issue = this.requireIssueVersion(issueId, expectedIssueVersion)
      if (issue.status !== 'failed') {
        throw new DomainError(ErrorCode.conflict, 'Only failed issues can be retried')
      }
      if (issue.dispatch.mode === 'require') this.assertRequiredProfileEnabled(issue.dispatch.profileId!)
      const next: IssueStatus = this.dependenciesSatisfied(issue.dependsOn) ? 'queued' : 'blocked'
      const now = nowIso()
      this.advanceIssue(issue.id, next, now)
      this.db.prepare('UPDATE issues SET current_run_id = NULL WHERE id = ?').run(issue.id)
      this.emit(issue.projectId, issue.id, null, 'issue.retried', { previousRunId: issue.currentRunId })
      return this.getIssue(issue.id)
    })
  }

  acceptIssue(actor: Actor, issueId: Id, deliveryId: Id, expectedIssueVersion: number): Issue {
    requireOperator(actor, 'accept issues')
    return this.tx(() => {
      const issue = this.requireIssueVersion(issueId, expectedIssueVersion)
      if (issue.status !== 'awaiting_review') {
        throw new DomainError(ErrorCode.conflict, 'Issue is not awaiting review')
      }
      const delivery = this.getDelivery(deliveryId)
      if (delivery.issueId !== issue.id) throw new DomainError(ErrorCode.invalidInput, 'Delivery does not belong to this issue')
      if (delivery.runId !== issue.currentRunId) throw new DomainError(ErrorCode.conflict, 'Delivery is not from the current Run')
      this.assertDeliveryInScope(issue, delivery)
      const now = nowIso()
      this.advanceIssue(issue.id, 'accepted', now)
      this.db.prepare('UPDATE issues SET accepted_delivery_id = ? WHERE id = ?').run(delivery.id, issue.id)
      this.emit(issue.projectId, issue.id, delivery.runId, 'issue.accepted', { deliveryId: delivery.id })
      this.unblockDependents(issue.id)
      return this.getIssue(issue.id)
    })
  }

  /**
   * Record that the main agent applied the accepted delivery to the project
   * target. `revision` is the full commit SHA for git projects, null for files
   * projects. Re-marking overwrites both values; dependents unblock when the
   * accepted delivery changes files and this marker is set.
   */
  markApplied(actor: Actor, issueId: Id, revision: string | null, expectedIssueVersion: number): Issue {
    requireOperator(actor, 'mark issues applied')
    return this.tx(() => {
      const issue = this.requireIssueVersion(issueId, expectedIssueVersion)
      if (issue.status !== 'accepted') {
        throw new DomainError(ErrorCode.conflict, 'Issue is not accepted')
      }
      const now = nowIso()
      this.db.prepare(
        'UPDATE issues SET applied_at = ?, applied_revision = ?, version = version + 1, updated_at = ? WHERE id = ?',
      ).run(now, revision, now, issue.id)
      this.emit(issue.projectId, issue.id, null, 'issue.applied', { revision })
      this.unblockDependents(issue.id)
      return this.getIssue(issue.id)
    })
  }

  reworkIssue(actor: Actor, issueId: Id, deliveryId: Id, instructions: string, expectedIssueVersion: number): Issue {
    requireOperator(actor, 'rework issues')
    const text = instructions.trim()
    if (!text) throw new DomainError(ErrorCode.invalidInput, 'Rework instructions are required')
    return this.tx(() => {
      const issue = this.requireIssueVersion(issueId, expectedIssueVersion)
      if (issue.status !== 'awaiting_review' && issue.status !== 'accepted') {
        throw new DomainError(ErrorCode.conflict, 'Issue is not awaiting review or accepted')
      }
      const delivery = this.getDelivery(deliveryId)
      if (delivery.issueId !== issue.id) throw new DomainError(ErrorCode.invalidInput, 'Delivery does not belong to this issue')
      if (issue.status === 'accepted') {
        if (issue.acceptedDeliveryId !== delivery.id) {
          throw new DomainError(ErrorCode.conflict, 'Rework must use the accepted delivery')
        }
        const activeDependent = this.db.prepare(
          `SELECT i.id, i.status FROM issues i
           JOIN issue_dependencies d ON d.issue_id = i.id
           WHERE d.depends_on = ? AND i.status NOT IN ('blocked', 'queued') LIMIT 1`,
        ).get(issue.id)
        if (activeDependent) {
          throw new DomainError(ErrorCode.conflict, 'A dependent issue has already started', {
            dependentIssueId: asText(activeDependent.id),
            status: asText(activeDependent.status),
          })
        }
      }
      const now = nowIso()
      const nextStatus: IssueStatus = this.dependenciesSatisfied(issue.dependsOn) ? 'queued' : 'blocked'
      if (issue.dispatch.mode === 'require') this.assertRequiredProfileEnabled(issue.dispatch.profileId!)
      this.advanceIssue(issue.id, nextStatus, now)
      if (issue.status === 'accepted') {
        this.db.prepare('UPDATE issues SET accepted_delivery_id = NULL, applied_at = NULL, applied_revision = NULL WHERE id = ?').run(issue.id)
        const queuedDependents = this.db.prepare(
          `SELECT i.id FROM issues i JOIN issue_dependencies d ON d.issue_id = i.id
           WHERE d.depends_on = ? AND i.status = 'queued'`,
        ).all(issue.id)
        for (const row of queuedDependents) {
          const dependentId = asText(row.id)
          this.db.prepare(
            `UPDATE issues SET status = 'blocked', version = version + 1, updated_at = ? WHERE id = ?`,
          ).run(now, dependentId)
          this.emit(issue.projectId, dependentId, null, 'issue.blocked', { reworkedDependency: issue.id })
        }
      }
      this.db.prepare(
        'INSERT INTO comments (id, issue_id, text, author, delivered, created_at) VALUES (?, ?, ?, ?, 0, ?)',
      ).run(newId(), issue.id, text, actor.id, now)
      this.emit(issue.projectId, issue.id, delivery.runId, 'issue.reworked', {
        deliveryId: delivery.id,
        previousRunId: issue.currentRunId,
      })
      return this.getIssue(issue.id)
    })
  }

  evaluateIssue(actor: Actor, issueId: Id, input: EvaluateInput, idempotency: IdempotencyRef): Evaluation {
    requireOperator(actor, 'evaluate issues')
    const issue = this.getIssue(issueId)
    return this.withIdempotency(actor, issue.projectId, 'issue.evaluate', idempotency, () => {
      const current = this.requireIssueVersion(issueId, input.expectedIssueVersion)
      if (current.status === 'cancelled') {
        throw new DomainError(ErrorCode.conflict, 'Cancelled issues cannot be evaluated')
      }
      if (!Number.isInteger(input.score) || input.score < 1 || input.score > 5) {
        throw new DomainError(ErrorCode.invalidInput, 'Score must be an integer from 1 to 5')
      }
      const run = this.getRun(input.runId).run
      if (run.issueId !== current.id) throw new DomainError(ErrorCode.invalidInput, 'Run does not belong to this issue')
      const deliveryId = input.deliveryId ?? null
      if (deliveryId) {
        const delivery = this.getDelivery(deliveryId)
        if (delivery.issueId !== current.id) throw new DomainError(ErrorCode.invalidInput, 'Delivery does not belong to this issue')
        if (delivery.runId !== run.id) throw new DomainError(ErrorCode.invalidInput, 'Delivery does not belong to the evaluated Run')
      }
      const previous = this.db.prepare('SELECT MAX(revision) AS revision FROM evaluations WHERE issue_id = ?').get(issueId)
      const revision = (asIntOrNull(previous?.revision) ?? 0) + 1
      const createdAt = nowIso()
      const id = newId()
      this.db.prepare('UPDATE evaluations SET active = 0 WHERE issue_id = ? AND active = 1').run(issueId)
      this.db.prepare(
        `INSERT INTO evaluations (
          id, issue_id, delivery_id, run_id, profile_id, profile_revision, score, comment, revision, active, evaluator_ref, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(
        id,
        issueId,
        deliveryId,
        run.id,
        run.profileId,
        run.profileRevision,
        input.score,
        input.comment,
        revision,
        actor.id,
        createdAt,
      )
      this.emit(current.projectId, issueId, run.id, 'evaluation.recorded', {
        score: input.score,
        revision,
        failedRun: run.status === 'failed',
      })
      return this.getActiveEvaluation(issueId)!
    })
  }

  listEvaluations(issueId: Id): Evaluation[] {
    this.getIssue(issueId)
    return this.db.prepare('SELECT * FROM evaluations WHERE issue_id = ? ORDER BY revision ASC').all(issueId).map((row) => this.mapEvaluation(row))
  }

  claimReadyIssue(actor: Actor, options: ClaimOptions): Claim | null {
    const profile = this.getProfile(options.profileId)
    if (profile.disabled) throw new DomainError(ErrorCode.conflict, 'Profile is disabled')
    return this.tx(() => {
      const rows = this.db.prepare(
        `SELECT * FROM issues
         WHERE status = 'queued'
           AND (
             (dispatch_mode = 'require' AND dispatch_profile_id = ?)
             OR dispatch_mode = 'auto'
           )
         ORDER BY created_at ASC, id ASC`,
      ).all(profile.id)
      for (const row of rows) {
        const issue = this.mapIssue(row)
        if (this.decisionFor(issue, profile).reason !== 'ready') continue
        const claimed = this.tryClaim(actor, issue, profile, options)
        if (claimed) return claimed
      }
      return null
    })
  }

  claimNextReadyIssue(actor: Actor, selectSource?: (project: Project) => string | null): Claim | null {
    if (actor.kind !== 'worker') throw new DomainError(ErrorCode.forbidden, 'Only workers may claim issues')
    return this.tx(() => {
      const projects = this.listProjects().items
      const profiles = this.listProfiles().items.filter((profile) => !profile.disabled)
      const cursor = this.db.prepare('SELECT project_id, profile_id FROM scheduler_cursor WHERE id = 1').get()!
      const rotate = <T extends { id: string }>(items: T[], after: string | null): T[] => {
        const index = items.findIndex((item) => item.id === after)
        return index < 0 ? items : [...items.slice(index + 1), ...items.slice(0, index + 1)]
      }
      for (const project of rotate(projects, asTextOrNull(cursor.project_id))) {
        const issues = this.db.prepare(`SELECT * FROM issues WHERE project_id = ? AND status = 'queued'
          ORDER BY created_at ASC, id ASC`).all(project.id).map((row) => this.mapIssue(row))
        if (issues.length === 0) continue
        for (const profile of rotate(profiles, asTextOrNull(cursor.profile_id))) {
          for (const issue of issues) {
            if (this.decisionFor(issue, profile).reason !== 'ready') continue
            const claim = this.tryClaim(actor, issue, profile, { profileId: profile.id,
              ...(selectSource ? { baseRef: selectSource(project) } : {}) })
            if (claim) {
              this.db.prepare('UPDATE scheduler_cursor SET project_id = ?, profile_id = ? WHERE id = 1').run(project.id, profile.id)
              return claim
            }
          }
        }
      }
      return null
    })
  }

  getDispatchDecision(issueId: Id, profileId?: Id): DispatchDecision {
    const issue = this.getIssue(issueId)
    if (profileId) return this.decisionFor(issue, this.getProfile(profileId))
    const profiles = issue.dispatch.mode === 'require' && issue.dispatch.profileId
      ? [this.getProfile(issue.dispatch.profileId)] : this.listProfiles().items.filter((item) => !item.disabled)
    if (profiles.length === 0) return { issueId, profileId: null, reason: 'profile_unavailable', detail: 'No enabled Profile is available' }
    const decisions = profiles.map((profile) => this.decisionFor(issue, profile))
    return decisions.find((decision) => decision.reason === 'ready') ?? decisions[0]!
  }

  getStoragePolicy(): StoragePolicy | null {
    const row = this.db.prepare('SELECT policy_json FROM storage_settings WHERE id = 1').get()
    return row ? parseJson<StoragePolicy>(row.policy_json) : null
  }

  storagePolicyDigest(): string {
    return sha256Json(this.getStoragePolicy() ?? DEFAULT_STORAGE_POLICY)
  }

  executionSnapshotDigest(runId: Id): string {
    const snapshot = this.getRun(runId).run.executionSnapshot
    if (!snapshot) throw new DomainError(ErrorCode.conflict, 'Historical execution configuration is unknown')
    return sha256Json(snapshot)
  }

  /** Admission observations are refreshed by the scheduler; refusal creates no Run. */
  setStorageAdmissions(admissions: Map<Id, StorageAdmission> | null): void {
    this.storageAdmissions = admissions
  }

  setExecutionPolicySupport(check: ((policy: { harnessId: string; attendance: AttendanceMode; accessMode: 'read-only' | 'workspace-write'; requireFull: boolean }) => string | null) | null): void {
    this.executionPolicySupport = check
  }

  listStorageReservations(): StorageReservation[] {
    return this.db.prepare('SELECT * FROM storage_reservations ORDER BY created_at, run_id').all().map((row) => ({
      runId: asText(row.run_id), generation: asInt(row.generation), bytes: asInt(row.bytes),
      remainingBytes: asInt(row.remaining_bytes), executionBaseBytes: asInt(row.execution_base_bytes),
      artifactReady: asInt(row.artifact_ready) === 1, published: asInt(row.published) === 1, createdAt: asText(row.created_at),
    }))
  }

  /** Short-lived readiness operations share the same durable reservation table. */
  reserveStorageOperation(id: Id, admission: StorageAdmission): void {
    this.tx(() => {
      if (this.listStorageReservations().some((row) => row.runId === id)) throw new DomainError(ErrorCode.conflict, 'Storage operation already exists')
      const failure = this.storageAdmissionFailure(admission)
      if (failure) throw new DomainError(ErrorCode.diskCapacity, failure)
      this.db.prepare(`INSERT INTO storage_reservations
        (run_id, generation, bytes, remaining_bytes, created_at) VALUES (?, 0, ?, ?, ?)`)
        .run(id, admission.requiredBytes, admission.requiredBytes, nowIso())
    })
  }

  confirmStorageOperationExit(id: Id): void {
    this.db.prepare('UPDATE storage_reservations SET operation_exit_confirmed = 1 WHERE run_id = ? AND generation = 0').run(id)
  }

  private remainingStorageBytes(observation: StorageObservation): number {
    return this.listStorageReservations().reduce((total, row) => total + Math.max(0,
      row.remainingBytes - Math.max(0, (observation.runBytes[row.runId] ?? 0) - row.executionBaseBytes)), 0)
  }

  private storageAdmissionFailure(admission: StorageAdmission | undefined): string | null {
    if (!admission) return 'Storage admission is awaiting a fresh measurement'
    const observation = admission.observation
    const age = Date.now() - Date.parse(observation.observedAt)
    const policy = this.getStoragePolicy() ?? DEFAULT_STORAGE_POLICY
    if (!Number.isFinite(age) || age < 0 || age > 10_000 || admission.policyDigest !== sha256Json(policy)) {
      return 'Storage measurement or policy changed; admission will refresh'
    }
    if (![observation.managedBytes, observation.freeBytes, admission.requiredBytes].every((value) => Number.isSafeInteger(value) && value >= 0)) {
      return 'Storage measurement is unavailable'
    }
    const remaining = this.remainingStorageBytes(observation)
    if (policy.maxManagedBytes !== null && observation.managedBytes + remaining + admission.requiredBytes > policy.maxManagedBytes) {
      return 'Managed storage budget cannot accommodate this work item'
    }
    if (observation.freeBytes - remaining - admission.requiredBytes < policy.minFreeBytes) return 'Volume free space is below the required headroom'
    return null
  }

  storageReservationBackend(): StorageReservationBackend {
    return {
      list: () => this.listStorageReservations(),
      acquire: (runId, bytes, observation) => this.tx(() => {
        const row = this.listStorageReservations().find((item) => item.runId === runId)
        if (!row) throw new DomainError(ErrorCode.conflict, 'Run must be admitted and reserved with its claim')
        if (!Number.isSafeInteger(bytes) || bytes < 0) throw new DomainError(ErrorCode.invalidInput, 'Invalid storage reservation')
        if (bytes <= row.bytes) return row
        const extra = bytes - row.bytes
        const policy = this.getStoragePolicy() ?? DEFAULT_STORAGE_POLICY
        const remaining = this.remainingStorageBytes(observation)
        if ((policy.maxManagedBytes !== null && observation.managedBytes + remaining + extra > policy.maxManagedBytes) ||
          observation.freeBytes - remaining - extra < policy.minFreeBytes) {
          throw new DomainError(ErrorCode.diskCapacity, 'Storage cannot extend the preparation reservation')
        }
        this.db.prepare('UPDATE storage_reservations SET bytes = ?, remaining_bytes = remaining_bytes + ? WHERE run_id = ?')
          .run(bytes, extra, runId)
        return { ...row, bytes, remainingBytes: row.remainingBytes + extra }
      }),
      materialized: (runId, remainingBytes, executionBaseBytes) => {
        if (![remainingBytes, executionBaseBytes].every((value) => Number.isSafeInteger(value) && value >= 0)) {
          throw new DomainError(ErrorCode.invalidInput, 'Invalid materialized storage measurement')
        }
        const changed = this.db.prepare('UPDATE storage_reservations SET remaining_bytes = ?, execution_base_bytes = ? WHERE run_id = ?')
          .run(remainingBytes, executionBaseBytes, runId)
        if (Number(changed.changes) === 0) throw new DomainError(ErrorCode.conflict, 'Storage reservation is missing')
      },
      artifactReady: (runId) => {
        const row = this.db.prepare('SELECT generation, operation_exit_confirmed FROM storage_reservations WHERE run_id = ?').get(runId)
        const confirmed = row && asInt(row.generation) === 0 ? asInt(row.operation_exit_confirmed) === 1 : this.hasConfirmedRunExit(runId)
        if (!confirmed) throw new DomainError(ErrorCode.conflict, 'Artifact publication requires confirmed worker exit')
        this.db.prepare('UPDATE storage_reservations SET artifact_ready = 1, remaining_bytes = 0 WHERE run_id = ?').run(runId)
      },
      assertCleanupAllowed: (runId) => this.assertStorageCleanupAllowed(runId),
      release: (runId) => {
        this.assertStorageCleanupAllowed(runId)
        this.db.prepare('DELETE FROM storage_reservations WHERE run_id = ?').run(runId)
      },
    }
  }

  private assertStorageCleanupAllowed(runId: string): void {
    const row = this.db.prepare('SELECT generation, operation_exit_confirmed, published FROM storage_reservations WHERE run_id = ?').get(runId)
    if (!row) throw new DomainError(ErrorCode.conflict, 'Storage reservation is missing')
    if (asInt(row.generation) === 0) {
      if (asInt(row.operation_exit_confirmed) !== 1) throw new DomainError(ErrorCode.conflict, 'Cannot clean storage for an unconfirmed operation')
      return
    }
    const { run } = this.getRun(runId)
    const unstarted = run.status === 'starting' && run.startedAt === null && run.sessionId === null
    if (unstarted) return
    if (!this.hasConfirmedRunExit(runId)) throw new DomainError(ErrorCode.conflict, 'Cannot clean storage for an unconfirmed worker')
    if (run.status === 'completed' && asInt(row.published) === 1) return
    const exit = this.db.prepare(`SELECT data FROM events WHERE run_id = ? AND type = 'run.process_exit'
      ORDER BY sequence DESC LIMIT 1`).get(runId)
    const workerNeverStarted = exit && parseJson<{ workerStarted?: unknown }>(exit.data).workerStarted === false
    const checkpoint = this.db.prepare('SELECT id FROM run_checkpoints WHERE run_id = ?').get(runId)
    if (['failed', 'cancelled', 'interrupted'].includes(run.status) && (workerNeverStarted || checkpoint)) return
    throw new DomainError(ErrorCode.conflict, 'Delivery or recovery checkpoint must be committed before cleanup')
  }
  saveStoragePolicy(actor: Actor, policy: StoragePolicy): StoragePolicy {
    requireOperator(actor, 'edit storage policy')
    const keys = ['maxManagedBytes', 'minFreeBytes', 'defaultRunReserveBytes', 'artifactPublishReserveBytes',
      'maxCacheBytes', 'executionRetentionHours', 'checkpointRetentionDays']
    if (!policy || typeof policy !== 'object' || Object.keys(policy).some((key) => !keys.includes(key))) {
      throw new DomainError(ErrorCode.invalidInput, 'Invalid storage policy')
    }
    for (const key of keys) {
      const value = policy[key as keyof StoragePolicy]
      if (value === null && ['maxManagedBytes', 'checkpointRetentionDays'].includes(key)) continue
      if (!Number.isSafeInteger(value) || Number(value) < 0) throw new DomainError(ErrorCode.invalidInput, `Invalid ${key}`)
    }
    if (policy.maxCacheBytes !== 0 || policy.executionRetentionHours !== 0 || policy.checkpointRetentionDays !== null) {
      throw new DomainError(ErrorCode.invalidInput, 'Phase 1 uses private copies, immediate successful-run cleanup and retained recovery checkpoints; cache and timed retention are unavailable')
    }
    this.tx(() => this.db.prepare('INSERT INTO storage_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET policy_json = excluded.policy_json')
      .run(JSON.stringify(policy)))
    return policy
  }

  getSchedulerSnapshot(projectId?: Id): SchedulerSnapshot {
    if (projectId) this.getProject(projectId)
    const settings = this.getSchedulerSettings()
    const active = this.activeCounts()
    const projects = projectId ? [this.getProjectDispatchState(projectId)] :
      this.listProjects().items.map((project) => this.getProjectDispatchState(project.id))
    const params = projectId ? [projectId] : []
    const rows = this.db.prepare(`SELECT id FROM issues ${projectId ? 'WHERE project_id = ?' : ''}
      ORDER BY created_at ASC, id ASC`).all(...params)
    return { settings, activeRunCount: active.total, projects,
      profileActiveCounts: active.profiles, providerActiveCounts: active.providers,
      decisions: rows.map((row) => ({ ...this.getDispatchDecision(asText(row.id)), issueTitle: this.getIssue(asText(row.id)).title })) }
  }

  private activeCounts(): { total: number; profiles: Record<string, number>; providers: Record<string, number> } {
    const rows = this.db.prepare(`SELECT profile_id, provider_ref FROM runs WHERE status IN ${OCCUPIED_RUN}`).all()
    const profiles: Record<string, number> = {}
    const providers: Record<string, number> = {}
    for (const row of rows) {
      const profileId = asText(row.profile_id)
      const provider = asText(row.provider_ref)
      profiles[profileId] = (profiles[profileId] ?? 0) + 1
      providers[provider] = (providers[provider] ?? 0) + 1
    }
    return { total: rows.length, profiles, providers }
  }

  private decisionFor(issue: Issue, profile: Profile): DispatchDecision {
    const result = (reason: DispatchReason, detail: string): DispatchDecision =>
      ({ issueId: issue.id, profileId: profile.id, reason, detail })
    const statusReason: Partial<Record<IssueStatus, DispatchReason>> = {
      blocked: 'dependency', starting: 'running', running: 'running', needs_input: 'needs_input',
      awaiting_review: 'review', accepted: 'awaiting_applied', failed: 'failed', cancelled: 'cancelled',
      recovery_required: 'recovery',
    }
    if (issue.status === 'accepted' && issue.acceptedDeliveryId) {
      const delivered = this.getDelivery(issue.acceptedDeliveryId)
      if (delivered.files.length === 0 || issue.applied !== null) {
        return result('complete', 'Accepted result is applied')
      }
    }
    if (issue.status !== 'queued') return result(statusReason[issue.status] ?? 'complete', `Issue is ${issue.status}`)
    if (issue.dispatch.mode === 'require' && issue.dispatch.profileId !== profile.id) return result('profile_unavailable', 'Issue requires another Profile')
    if (profile.disabled) return result('profile_unavailable', 'Profile is disabled')
    const harness = getHarness(profile.harnessId)
    if (!harness) return result('profile_unavailable', 'This harness is not supported')
    const config = resolveProfileConfig({}, profile)
    const capability = JSON.parse(config.configJson) as Record<string, unknown>
    if (['agy', 'codex'].includes(harness.protocol) && issue.attendance !== 'bounded-unattended') {
      return result('profile_unavailable', `${harness.name} print mode requires bounded-unattended attendance`)
    }
    if (capability.maxAccessMode === 'read-only' && issue.accessMode !== 'read-only') return result('profile_unavailable', 'Profile permits read-only work only')
    if (capability.maxAttendance === 'manual' && issue.attendance === 'bounded-unattended') return result('profile_unavailable', 'Profile requires manual attendance')
    // Stored values are never rewritten; a pre-upgrade 'full' issue reports
    // that its isolation can no longer be provided.
    if (issue.isolationRequirement === 'full') {
      return result('profile_unavailable', 'full isolation is no longer supported; cancel or re-create this issue')
    }
    const unsupportedPolicy = this.executionPolicySupport?.({ harnessId: profile.harnessId, attendance: issue.attendance ?? 'manual', accessMode: issue.accessMode ?? 'workspace-write',
      requireFull: false })
    if (unsupportedPolicy) return result('profile_unavailable', unsupportedPolicy)
    if (this.getProject(issue.projectId).archivedAt !== null) return result('archived', 'Project is archived')
    if (!this.dependenciesSatisfied(issue.dependsOn)) return result('dependency', 'Dependencies must be accepted and applied')
    const dispatch = this.getProjectDispatchState(issue.projectId)
    if (dispatch.paused) return result('paused', 'Project dispatch is paused')
    if (dispatch.environmentBlock) return result('environment', dispatch.environmentBlock.diagnostic)
    const active = this.activeCounts()
    const settings = this.getSchedulerSettings()
    if (active.total >= settings.globalMaxActive) return result('global_capacity', 'Global capacity is full')
    if ((active.profiles[profile.id] ?? 0) >= (settings.profileLimits[profile.id] ?? Infinity)) return result('profile_capacity', 'Profile capacity is full')
    if ((active.providers[profile.providerRef] ?? 0) >= (settings.providerLimits[profile.providerRef] ?? Infinity)) return result('provider_capacity', 'Provider capacity is full')
    if ((issue.ownedPaths?.length ?? 0) > 0) {
      const occupied = this.db.prepare(`SELECT DISTINCT i.* FROM issues i JOIN runs r ON r.issue_id = i.id
        WHERE i.project_id = ? AND i.id != ? AND r.status IN ${OCCUPIED_RUN}`).all(issue.projectId, issue.id)
      if (occupied.some((row) => {
        const other = this.mapIssue(row)
        return (other.ownedPaths ?? []).some((path) => issue.ownedPaths!.some((own) => scopesOverlap(path, own)))
      })) return result('scope_busy', 'Declared ownership overlaps a running issue')
    }
    if (this.storageAdmissions !== null) {
      const failure = this.storageAdmissionFailure(this.storageAdmissions.get(issue.id))
      if (failure) return result('storage_capacity', failure)
    }
    return result('ready', 'Ready to claim')
  }

  bindRun(_actor: Actor, runId: Id, expectedGeneration: number, input: BindRunInput): Run {
    return this.tx(() => {
      const { run, issue } = this.requireLiveClaim(runId, expectedGeneration)
      this.db.prepare(
        `UPDATE runs SET
           session_id = COALESCE(?, session_id),
           workspace_path = COALESCE(?, workspace_path),
           base_ref = COALESCE(?, base_ref)
         WHERE id = ?`,
      ).run(input.sessionId ?? null, input.workspacePath ?? null, input.baseRef ?? null, run.id)
      this.emit(issue.projectId, issue.id, run.id, 'run.bound', { sessionId: input.sessionId ?? null })
      return this.getRun(run.id).run
    })
  }

  bindRunInput(_actor: Actor, runId: Id, expectedGeneration: number, binding: RunInputBinding): Run {
    return this.tx(() => {
      const { run } = this.requireLiveClaim(runId, expectedGeneration)
      if (run.inputBinding) throw new DomainError(ErrorCode.conflict, 'Run input is already bound')
      if (run.status !== 'starting') throw new DomainError(ErrorCode.conflict, 'Input must bind before execution')
      if (!run.executionSnapshot || binding.executionSnapshotDigest !== sha256Json(run.executionSnapshot)) {
        throw new DomainError(ErrorCode.invalidInput, 'Input binding does not match the execution snapshot')
      }
      if (!/^[a-f0-9]{64}$/.test(binding.materializedDigest) || !['fixed-commit', 'captured-bytes'].includes(binding.captureGuarantee)) {
        throw new DomainError(ErrorCode.invalidInput, 'Invalid Run input binding')
      }
      if (binding.harnessConfigDigest !== undefined && binding.harnessConfigDigest !== null
        && !/^[a-f0-9]{64}$/.test(binding.harnessConfigDigest)) throw new DomainError(ErrorCode.invalidInput, 'Invalid harness configuration digest')
      this.db.prepare('UPDATE runs SET input_binding = ? WHERE id = ?').run(JSON.stringify(binding), runId)
      return this.getRun(runId).run
    })
  }

  deferUnstartedRun(_actor: Actor, runId: Id, expectedGeneration: number, diagnostic: string): void {
    this.tx(() => {
      const { run, issue } = this.requireLiveClaim(runId, expectedGeneration)
      if (run.status !== 'starting' || run.startedAt !== null || run.sessionId !== null) {
        throw new DomainError(ErrorCode.conflict, 'Only unstarted preparation may return to the queue')
      }
      const now = nowIso()
      this.db.prepare("UPDATE runs SET status = 'cancelled', ended_at = ? WHERE id = ?").run(now, runId)
      this.advanceIssue(issue.id, 'queued', now)
      this.db.prepare('UPDATE issues SET current_run_id = NULL WHERE id = ?').run(issue.id)
      this.emit(issue.projectId, issue.id, runId, 'run.preparation_deferred', { diagnostic })
    })
  }

  markRunRunning(_actor: Actor, runId: Id, expectedGeneration: number): Run {
    return this.tx(() => {
      const { run, issue } = this.requireLiveClaim(runId, expectedGeneration)
      const now = nowIso()
      this.db.prepare(`UPDATE runs SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?`).run(now, run.id)
      this.db.prepare(`UPDATE issues SET status = 'running', version = version + 1, updated_at = ? WHERE id = ?`).run(now, issue.id)
      this.emit(issue.projectId, issue.id, run.id, 'run.started', {})
      this.emit(issue.projectId, issue.id, run.id, 'issue.started', {})
      return this.getRun(run.id).run
    })
  }

  askQuestion(_actor: Actor, runId: Id, expectedGeneration: number, items: PendingQuestionItem[]): PendingQuestion {
    if (items.length === 0) throw new DomainError(ErrorCode.invalidInput, 'Question items are required')
    return this.tx(() => {
      const { run, issue } = this.requireLiveClaim(runId, expectedGeneration)
      const createdAt = nowIso()
      const question: PendingQuestion = {
        id: newId(),
        runId: run.id,
        issueId: issue.id,
        createdAt,
        questions: items,
        answeredAt: null,
        answers: null,
      }
      this.db.prepare(
        `INSERT INTO questions (id, issue_id, run_id, generation, items, answers, created_at, answered_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)`,
      ).run(question.id, issue.id, run.id, expectedGeneration, JSON.stringify(items), createdAt)
      this.db.prepare(`UPDATE runs SET status = 'needs_input' WHERE id = ?`).run(run.id)
      this.db.prepare(`UPDATE issues SET status = 'needs_input', version = version + 1, updated_at = ? WHERE id = ?`).run(createdAt, issue.id)
      this.emit(issue.projectId, issue.id, run.id, 'question.asked', { questionId: question.id })
      return question
    })
  }

  answerQuestion(_actor: Actor, runId: Id, questionId: Id, answers: Record<string, string>): PendingQuestion {
    return this.tx(() => {
      const runRow = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
      if (!runRow) throw new DomainError(ErrorCode.notFound, 'Run not found')
      const run = this.mapRun(runRow)
      const issue = this.getIssue(run.issueId)
      if (!LIVE_RUN.has(run.status) || !LIVE_ISSUE.has(issue.status)) {
        throw new DomainError(ErrorCode.conflict, 'Question belongs to a Run that is no longer active')
      }
      const row = this.db.prepare('SELECT * FROM questions WHERE id = ? AND run_id = ?').get(questionId, runId)
      if (!row) throw new DomainError(ErrorCode.notFound, 'Question not found')
      if (asTextOrNull(row.answered_at)) {
        throw new DomainError(ErrorCode.conflict, 'Question is no longer pending')
      }
      if (asInt(row.generation) !== this.issueGeneration(issue.id) || issue.currentRunId !== run.id) {
        throw new DomainError(ErrorCode.lateResult, 'Question is stale after a newer generation')
      }
      const items = parseJson<PendingQuestionItem[]>(row.items)
      this.assertAnswers(items, answers)
      const answeredAt = nowIso()
      this.db.prepare('UPDATE questions SET answers = ?, answered_at = ? WHERE id = ? AND answered_at IS NULL').run(
        JSON.stringify(answers),
        answeredAt,
        questionId,
      )
      const pending = this.db.prepare('SELECT COUNT(*) AS n FROM questions WHERE run_id = ? AND answered_at IS NULL').get(runId)
      if (asInt(pending?.n) === 0 && LIVE_RUN.has(run.status)) {
        this.db.prepare(`UPDATE runs SET status = 'running' WHERE id = ?`).run(run.id)
        this.db.prepare(`UPDATE issues SET status = 'running', version = version + 1, updated_at = ? WHERE id = ?`).run(answeredAt, issue.id)
      }
      this.emit(issue.projectId, issue.id, run.id, 'question.answered', { questionId })
      return this.mapQuestion(this.db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId)!)
    })
  }

  addRunMessage(_actor: Actor, runId: Id, text: string): StoredMessage {
    const trimmed = text.trim()
    if (!trimmed) throw new DomainError(ErrorCode.invalidInput, 'Message text is required')
    const run = this.getRun(runId).run
    const createdAt = nowIso()
    const message: StoredMessage = {
      id: newId(),
      runId,
      text: trimmed,
      stored: true,
      delivered: false,
      createdAt,
    }
    this.db.prepare('INSERT INTO run_messages (id, run_id, text, delivered, created_at) VALUES (?, ?, ?, 0, ?)').run(
      message.id,
      run.id,
      trimmed,
      createdAt,
    )
    return message
  }

  listRunMessages(runId: Id): StoredMessage[] {
    this.getRun(runId)
    return this.db.prepare('SELECT * FROM run_messages WHERE run_id = ? ORDER BY created_at ASC, id ASC').all(runId)
      .map((row) => ({
        id: asText(row.id),
        runId: asText(row.run_id),
        text: asText(row.text),
        stored: true as const,
        delivered: asInt(row.delivered) !== 0,
        createdAt: asText(row.created_at),
      }))
  }

  markRunMessageDelivered(messageId: Id): void {
    this.db.prepare('UPDATE run_messages SET delivered = 1 WHERE id = ?').run(messageId)
  }

  completeRun(_actor: Actor, runId: Id, expectedGeneration: number, delivery: DeliveryInput): Delivery {
    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM deliveries WHERE run_id = ?').get(runId)
      if (existing) {
        const current = this.mapDelivery(existing)
        const detail = this.getRun(runId)
        const issueGeneration = this.issueGeneration(detail.run.issueId)
        if (detail.facts.generation !== expectedGeneration || issueGeneration !== expectedGeneration) {
          throw new DomainError(ErrorCode.lateResult, 'Delivery belongs to a previous generation')
        }
        if (current.manifestSha256 !== delivery.manifestSha256) {
          throw new DomainError(ErrorCode.conflict, 'Run already has a different delivery')
        }
        return current
      }
      const { run, issue } = this.requireLiveClaim(runId, expectedGeneration)
      if (!LIVE_ISSUE.has(issue.status)) {
        throw new DomainError(ErrorCode.lateResult, 'Issue is no longer accepting run results')
      }
      this.assertDelivery(delivery)
      if (run.executionSnapshot?.accessMode === 'read-only' && delivery.files.length !== 0) {
        throw new DomainError(ErrorCode.invalidInput, 'Read-only Runs cannot publish project file changes')
      }
      const createdAt = nowIso()
      const record: Delivery = {
        id: delivery.id ?? newId(),
        issueId: issue.id,
        runId: run.id,
        profileId: run.profileId,
        profileRevision: run.profileRevision,
        summary: delivery.summary,
        finalResponse: delivery.finalResponse ?? null,
        files: delivery.files,
        evidence: delivery.evidence,
        manifestSha256: delivery.manifestSha256,
        createdAt,
      }
      this.db.prepare(
        `INSERT INTO deliveries (
          id, issue_id, run_id, profile_id, profile_revision, summary, final_response, files, evidence, manifest_sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.issueId,
        record.runId,
        record.profileId,
        record.profileRevision,
        record.summary,
        record.finalResponse,
        JSON.stringify(record.files),
        JSON.stringify(record.evidence),
        record.manifestSha256,
        createdAt,
      )
      this.db.prepare(`UPDATE runs SET status = 'completed', ended_at = ? WHERE id = ?`).run(createdAt, run.id)
      this.db.prepare('UPDATE storage_reservations SET published = 1 WHERE run_id = ?').run(run.id)
      this.db.prepare(`UPDATE issues SET status = 'awaiting_review', version = version + 1, updated_at = ? WHERE id = ?`).run(createdAt, issue.id)
      this.emit(issue.projectId, issue.id, run.id, 'run.completed', { deliveryId: record.id })
      this.emit(issue.projectId, issue.id, run.id, 'issue.awaiting_review', { deliveryId: record.id })
      return record
    })
  }

  failRun(_actor: Actor, runId: Id, expectedGeneration: number, diagnostic: string): Run {
    return this.tx(() => {
      const runRow = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
      if (!runRow) throw new DomainError(ErrorCode.notFound, 'Run not found')
      const run = this.mapRun(runRow)
      if (run.status === 'failed' && asInt(runRow.generation) === expectedGeneration) return run
      const { issue } = this.requireLiveClaim(runId, expectedGeneration)
      const now = nowIso()
      this.db.prepare(`UPDATE runs SET status = 'failed', ended_at = ? WHERE id = ?`).run(now, run.id)
      this.db.prepare(`UPDATE issues SET status = 'failed', version = version + 1, updated_at = ? WHERE id = ?`).run(now, issue.id)
      this.emit(issue.projectId, issue.id, run.id, 'run.failed', { diagnostic })
      this.emit(issue.projectId, issue.id, run.id, 'issue.failed', { diagnostic })
      return this.getRun(run.id).run
    })
  }

  /** Fence a Run whose managed process range has not been proven empty. */
  requireRunRecovery(actor: Actor, runId: Id, expectedGeneration: number, diagnostic: string): Run {
    if (actor.kind !== 'worker') throw new DomainError(ErrorCode.forbidden, 'Only the run supervisor may require recovery')
    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
      if (!row) throw new DomainError(ErrorCode.notFound, 'Run not found')
      const run = this.mapRun(row)
      if (run.status === 'recovery_required') return run
      const { issue } = this.requireLiveClaim(runId, expectedGeneration)
      const now = nowIso()
      this.db.prepare(`UPDATE runs SET status = 'recovery_required' WHERE id = ?`).run(run.id)
      this.db.prepare(
        `UPDATE issues SET status = 'recovery_required', version = version + 1, generation = generation + 1, updated_at = ? WHERE id = ?`,
      ).run(now, issue.id)
      this.emit(issue.projectId, issue.id, run.id, 'run.recovery_required', { diagnostic })
      this.emit(issue.projectId, issue.id, run.id, 'issue.recovery_required', { diagnostic })
      return this.getRun(run.id).run
    })
  }

  getRun(id: Id): RunDetail {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id)
    if (!row) throw new DomainError(ErrorCode.notFound, 'Run not found')
    return {
      run: this.mapRun(row),
      facts: { generation: asInt(row.generation), claimedBy: asTextOrNull(row.claimed_by) },
    }
  }

  listRuns(issueId: Id): Run[] {
    return this.db.prepare('SELECT * FROM runs WHERE issue_id = ? ORDER BY attempt ASC').all(issueId).map((row) => this.mapRun(row))
  }

  hasConfirmedRunExit(runId: Id): boolean {
    this.getRun(runId)
    const row = this.db.prepare(`SELECT data FROM events WHERE run_id = ? AND type = 'run.process_exit'
      ORDER BY sequence DESC LIMIT 1`).get(runId)
    if (!row) return false
    return parseJson<{ rangeExited?: unknown }>(row.data).rangeExited === true
  }

  recordCheckpoint(actor: Actor, input: Omit<RunCheckpoint, 'createdAt'>): RunCheckpoint {
    if (actor.kind !== 'worker') throw new DomainError(ErrorCode.forbidden, 'Only the supervisor may record checkpoints')
    return this.tx(() => {
      const run = this.getRun(input.runId).run
      if (run.issueId !== input.issueId) throw new DomainError(ErrorCode.invalidInput, 'Checkpoint issue and Run differ')
      if (!['failed', 'cancelled', 'interrupted'].includes(run.status) || !this.hasConfirmedRunExit(run.id)) {
        throw new DomainError(ErrorCode.conflict, 'Checkpoint requires a confirmed stopped unfinished Run')
      }
      if (!/^[a-f0-9-]{36}$/i.test(input.id) || !input.manifestSha256.trim() || !Array.isArray(input.files)) {
        throw new DomainError(ErrorCode.invalidInput, 'Invalid checkpoint artifact')
      }
      const existing = this.db.prepare('SELECT * FROM run_checkpoints WHERE run_id = ?').get(run.id)
      if (existing) {
        if (asText(existing.id) === input.id && asText(existing.manifest_sha256) === input.manifestSha256) return this.mapCheckpoint(existing)
        throw new DomainError(ErrorCode.conflict, 'Run already has a checkpoint')
      }
      const createdAt = nowIso()
      this.db.prepare(`INSERT INTO run_checkpoints
        (id, issue_id, run_id, base_ref, manifest_sha256, files, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(input.id, input.issueId, input.runId,
        input.baseRef, input.manifestSha256, JSON.stringify(input.files), input.reason, createdAt)
      const issue = this.getIssue(input.issueId)
      this.emit(issue.projectId, issue.id, run.id, 'run.checkpoint_recorded', { checkpointId: input.id })
      return this.getCheckpoint(input.id)
    })
  }

  getCheckpoint(id: Id): RunCheckpoint {
    const row = this.db.prepare('SELECT * FROM run_checkpoints WHERE id = ?').get(id)
    if (!row) throw new DomainError(ErrorCode.notFound, 'Checkpoint not found')
    return this.mapCheckpoint(row)
  }

  listCheckpoints(issueId: Id): RunCheckpoint[] {
    this.getIssue(issueId)
    return this.db.prepare('SELECT * FROM run_checkpoints WHERE issue_id = ? ORDER BY created_at ASC, id ASC')
      .all(issueId).map((row) => this.mapCheckpoint(row))
  }

  resumeCheckpoint(actor: Actor, issueId: Id, checkpointId: Id, expectedIssueVersion: number): Issue {
    requireOperator(actor, 'resume checkpoints')
    return this.tx(() => {
      const issue = this.requireIssueVersion(issueId, expectedIssueVersion)
      const checkpoint = this.getCheckpoint(checkpointId)
      if (checkpoint.issueId !== issue.id) throw new DomainError(ErrorCode.invalidInput, 'Checkpoint belongs to another issue')
      const run = this.getRun(checkpoint.runId).run
      if (!['failed', 'cancelled', 'interrupted'].includes(run.status) || !this.hasConfirmedRunExit(run.id)) {
        throw new DomainError(ErrorCode.conflict, 'Checkpoint Run lacks confirmed exit proof')
      }
      if (!['failed', 'cancelled'].includes(issue.status) || issue.currentRunId !== run.id) {
        throw new DomainError(ErrorCode.conflict, 'Issue cannot resume this checkpoint')
      }
      if (issue.dispatch.mode === 'require') this.assertRequiredProfileEnabled(issue.dispatch.profileId!)
      const status = this.dependenciesSatisfied(issue.dependsOn) ? 'queued' : 'blocked'
      this.db.prepare(`UPDATE issues SET status = ?, current_run_id = NULL, version = version + 1,
        generation = generation + 1, updated_at = ? WHERE id = ?`).run(status, nowIso(), issue.id)
      this.emit(issue.projectId, issue.id, run.id, 'issue.checkpoint_resumed', { checkpointId })
      return this.getIssue(issue.id)
    })
  }

  getDelivery(id: Id): Delivery {
    const row = this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id)
    if (!row) throw new DomainError(ErrorCode.notFound, 'Delivery not found')
    return this.mapDelivery(row)
  }

  listDeliveries(issueId: Id): Delivery[] {
    return this.db.prepare('SELECT * FROM deliveries WHERE issue_id = ? ORDER BY created_at ASC, id ASC').all(issueId).map((row) => this.mapDelivery(row))
  }

  /** Attachment bytes for run preparation; metadata lives on the Issue itself. */
  issueAttachmentBytes(issueId: Id): { name: string; bytes: Uint8Array }[] {
    return this.db.prepare('SELECT name, bytes FROM issue_attachments WHERE issue_id = ? ORDER BY rowid').all(issueId)
      .map((row) => ({ name: asText(row.name), bytes: row.bytes as Uint8Array }))
  }

  private attachmentsOf(issueId: Id): { name: string; size: number; sha256: string }[] {
    return this.db.prepare('SELECT name, size, sha256 FROM issue_attachments WHERE issue_id = ? ORDER BY rowid').all(issueId)
      .map((row) => ({ name: asText(row.name), size: asInt(row.size), sha256: asText(row.sha256) }))
  }

  listPendingQuestions(issueId: Id): PendingQuestion[] {
    return this.db.prepare(`SELECT q.* FROM questions q
      JOIN runs r ON r.id = q.run_id
      JOIN issues i ON i.id = q.issue_id
      WHERE q.issue_id = ? AND q.answered_at IS NULL AND i.current_run_id = q.run_id
        AND r.status IN ('starting','running','needs_input','cancelling')
        AND i.status IN ('starting','running','needs_input')
      ORDER BY q.created_at ASC`).all(issueId).map((row) => this.mapQuestion(row))
  }

  listAnsweredQuestions(issueId: Id): PendingQuestion[] {
    this.getIssue(issueId)
    return this.db.prepare('SELECT * FROM questions WHERE issue_id = ? AND answered_at IS NOT NULL ORDER BY answered_at ASC, id ASC')
      .all(issueId).map((row) => this.mapQuestion(row))
  }

  /**
   * Older databases may hold an interrupted apply: any `applications` row in
   * `applying` or `recovery_required` means the project target may be
   * half-written. Refuse to open until the operator finishes or rolls it back
   * with an ALLMIND version that still writes targets (commit f0ae29a or
   * earlier). Rows in any other status are inert history.
   */
  private assertApplicationsResolved(): void {
    const row = this.db.prepare(
      `SELECT id FROM applications WHERE status IN ('applying','recovery_required') LIMIT 1`,
    ).get()
    if (row) {
      throw new DomainError(ErrorCode.conflict,
        'An interrupted application may have left the project target half-written; ' +
        'finish or roll it back with ALLMIND at commit f0ae29a or earlier before upgrading',
        { applicationId: asText(row.id) })
    }
  }

  listEvents(filter: ListEventsFilter = {}): Page<IssueEvent> {
    const limit = clampLimit(filter.limit)
    let after: number
    try {
      after = parseAfter(filter.after)
    } catch {
      throw new DomainError(ErrorCode.invalidInput, 'Invalid event cursor')
    }
    const params: SQLInputValue[] = [after]
    let sql = 'SELECT * FROM events WHERE sequence > ?'
    if (filter.projectId) {
      sql += ' AND project_id = ?'
      params.push(filter.projectId)
    }
    if (filter.runId) {
      sql += ' AND run_id = ?'
      params.push(filter.runId)
    }
    sql += ' ORDER BY sequence ASC LIMIT ?'
    params.push(limit + 1)
    const rows = this.db.prepare(sql).all(...params)
    const extra = rows.length > limit
    const items = (extra ? rows.slice(0, limit) : rows).map((row) => this.mapEvent(row))
    const last = items[items.length - 1]
    return { items, nextCursor: extra && last ? String(last.sequence) : null }
  }

  /** Latest event per requested type for one run, e.g. `run.route` or `run.failed`. */
  latestRunEvents(runId: Id, types: string[]): Map<string, IssueEvent> {
    const result = new Map<string, IssueEvent>()
    if (types.length === 0) return result
    const placeholders = types.map(() => '?').join(', ')
    const rows = this.db.prepare(
      `SELECT * FROM events WHERE run_id = ? AND type IN (${placeholders}) ORDER BY sequence DESC`,
    ).all(runId, ...types)
    for (const row of rows) {
      const event = this.mapEvent(row)
      if (!result.has(event.type)) result.set(event.type, event)
    }
    return result
  }

  /** The last `n` events of one type for a run, in chronological order. */
  runEventTail(runId: Id, type: string, n: number): IssueEvent[] {
    const rows = this.db.prepare(
      'SELECT * FROM events WHERE run_id = ? AND type = ? ORDER BY sequence DESC LIMIT ?',
    ).all(runId, type, Math.max(1, Math.trunc(n)))
    return rows.reverse().map((row) => this.mapEvent(row))
  }

  /** created_at of the newest recorded event for a run; null when it has none. */
  lastRunEventAt(runId: Id): ISODate | null {
    const row = this.db.prepare(
      'SELECT created_at FROM events WHERE run_id = ? ORDER BY sequence DESC LIMIT 1',
    ).get(runId)
    return row ? asText(row.created_at) : null
  }

  /**
   * Status overview rows for the compact agent `status` view. `open` keeps
   * in-flight statuses plus accepted-but-unapplied issues that still carry
   * files; applied or empty accepted issues and cancelled issues drop out.
   * Cursor is over (updated_at DESC, id DESC).
   */
  listWorkIssues(filter: { projectIds: Id[] | null; open: boolean; cursor?: string | null; limit?: number }): Page<Issue> {
    const limit = Math.max(1, Math.min(50, Math.trunc(filter.limit ?? 20)))
    const params: SQLInputValue[] = []
    let sql = 'SELECT * FROM issues WHERE 1 = 1'
    if (filter.projectIds !== null) {
      if (filter.projectIds.length === 0) return { items: [], nextCursor: null }
      sql += ` AND project_id IN (${filter.projectIds.map(() => '?').join(', ')})`
      params.push(...filter.projectIds)
    }
    if (filter.open) {
      sql += ` AND (status IN ('queued','blocked','starting','running','needs_input','awaiting_review','failed','recovery_required')
        OR (status = 'accepted' AND applied_at IS NULL AND accepted_delivery_id IS NOT NULL
            AND (SELECT files FROM deliveries WHERE id = issues.accepted_delivery_id) != '[]'))`
    }
    if (filter.cursor) {
      const separator = filter.cursor.lastIndexOf('~')
      const at = filter.cursor.slice(0, separator)
      const id = filter.cursor.slice(separator + 1)
      if (separator < 0 || at === '' || id === '') {
        throw new DomainError(ErrorCode.invalidInput, 'Invalid issue cursor')
      }
      sql += ' AND (updated_at < ? OR (updated_at = ? AND id < ?))'
      params.push(at, at, id)
    }
    sql += ' ORDER BY updated_at DESC, id DESC LIMIT ?'
    params.push(limit + 1)
    const rows = this.db.prepare(sql).all(...params)
    const extra = rows.length > limit
    const items = (extra ? rows.slice(0, limit) : rows).map((row) => this.mapIssue(row))
    const last = items[items.length - 1]
    return { items, nextCursor: extra && last ? `${last.updatedAt}~${last.id}` : null }
  }

  /** Status counts across the caller-visible projects, regardless of filters. */
  workIssueCounts(projectIds: Id[] | null): Record<string, number> {
    const params: SQLInputValue[] = []
    let sql = 'SELECT status, COUNT(*) AS count FROM issues WHERE 1 = 1'
    if (projectIds !== null) {
      if (projectIds.length === 0) return {}
      sql += ` AND project_id IN (${projectIds.map(() => '?').join(', ')})`
      params.push(...projectIds)
    }
    sql += ' GROUP BY status'
    const counts: Record<string, number> = {}
    for (const row of this.db.prepare(sql).all(...params)) counts[asText(row.status)] = asInt(row.count)
    return counts
  }

  recordRunEvent(actor: Actor, runId: Id, expectedGeneration: number, type: string, data: unknown): void {
    if (actor.kind !== 'worker') throw new DomainError(ErrorCode.forbidden, 'Only the run supervisor may record execution events')
    if (!type.startsWith('run.')) throw new DomainError(ErrorCode.invalidInput, 'Execution events must use the run namespace')
    if (type === 'run.process_exit' && (typeof data !== 'object' || data === null ||
      !('rangeExited' in data) || typeof data.rangeExited !== 'boolean')) {
      throw new DomainError(ErrorCode.invalidInput, 'Process exit event requires a boolean rangeExited')
    }
    this.tx(() => {
      const detail = this.getRun(runId)
      const issue = this.getIssue(detail.run.issueId)
      if (detail.facts.generation !== expectedGeneration || issue.currentRunId !== runId) {
        throw new DomainError(ErrorCode.lateResult, 'Execution event belongs to a superseded run')
      }
      this.emit(issue.projectId, issue.id, runId, type, data)
    })
  }

  recoverInterrupted(): RecoveredRun[] {
    return this.tx(() => {
      const live = this.db.prepare(
        `SELECT * FROM runs WHERE status IN ('starting','running','needs_input','cancelling','recovery_required')`,
      ).all()
      const recovered: RecoveredRun[] = []
      const now = nowIso()
      for (const row of live) {
        const run = this.mapRun(row)
        const previousStatus = run.status
        const exited = this.hasConfirmedRunExit(run.id)
        if (previousStatus === 'recovery_required' && !exited) continue
        const nextRun: RunStatus = exited ? 'interrupted' : 'recovery_required'
        this.db.prepare(`UPDATE runs SET status = ?, ended_at = ? WHERE id = ?`).run(nextRun, exited ? now : null, run.id)
        const issue = this.getIssue(run.issueId)
        if (LIVE_ISSUE.has(issue.status) || issue.status === 'recovery_required') {
          const next: IssueStatus = exited ? 'failed' : 'recovery_required'
          this.db.prepare(
            `UPDATE issues SET status = ?, version = version + 1, generation = generation + 1, updated_at = ? WHERE id = ?`,
          ).run(next, now, issue.id)
          this.emit(issue.projectId, issue.id, run.id, 'issue.recovered', { status: next })
        }
        this.emit(issue.projectId, issue.id, run.id, exited ? 'run.interrupted' : 'run.recovery_required', { previousStatus })
        recovered.push({ runId: run.id, issueId: issue.id, previousStatus })
      }
      return recovered
    })
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) STRICT
    `)
    const row = this.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()
    const version = row?.version === null || row?.version === undefined ? 0 : asInt(row.version)
    if (version > SCHEMA_VERSION) throw new DomainError(ErrorCode.conflict, 'Database schema is newer than this ALLMIND version')
    if (version < 1) this.tx(() => {
      this.db.exec(MIGRATION_V1)
      this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(nowIso())
    })
    if (version < 2) this.tx(() => {
      this.db.exec(MIGRATION_V2)
      this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (2, ?)').run(nowIso())
    })
    if (version < 3) this.tx(() => {
      this.db.exec(MIGRATION_V3)
      this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (3, ?)').run(nowIso())
    })
    if (version < 4) this.tx(() => {
      this.db.exec(MIGRATION_V4)
      this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (4, ?)').run(nowIso())
    })
    if (version < 5) this.tx(() => {
      this.db.exec(MIGRATION_V5)
      this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (5, ?)').run(nowIso())
    })
    if (version < 6) this.tx(() => {
      this.db.exec(MIGRATION_V6)
      this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (6, ?)').run(nowIso())
    })
    if (version < 7) this.tx(() => {
      this.db.exec(MIGRATION_V7)
      this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (7, ?)').run(nowIso())
    })
    if (version < 8) this.tx(() => {
      this.db.exec(MIGRATION_V8)
      this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (8, ?)').run(nowIso())
    })
    if (version < 9) this.tx(() => {
      this.db.exec(MIGRATION_V9)
      this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (9, ?)').run(nowIso())
    })
  }

  private tx<T>(fn: () => T): T {
    const nested = this.db.isTransaction
    if (!nested) this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      if (!nested) this.db.exec('COMMIT')
      return value
    } catch (error) {
      if (!nested && this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  getIdempotencyResult<T>(actor: Actor, projectId: Id, operation: string, ref: IdempotencyRef): T | undefined {
    if (!ref.key.trim()) throw new DomainError(ErrorCode.invalidInput, 'Idempotency-Key is required')
    const existing = this.db.prepare(`SELECT body_hash, result_json FROM idempotency
      WHERE actor_id = ? AND project_id = ? AND operation = ? AND key = ?`).get(actor.id, projectId, operation, ref.key)
    if (!existing) return undefined
    if (asText(existing.body_hash) !== sha256Json(ref.body)) {
      throw new DomainError(ErrorCode.idempotencyConflict, 'Idempotency-Key was reused with a different body')
    }
    return JSON.parse(asText(existing.result_json)) as T
  }

  private withIdempotency<T>(actor: Actor, projectId: Id, operation: string, ref: IdempotencyRef, fn: () => T): T {
    if (!ref.key.trim()) throw new DomainError(ErrorCode.invalidInput, 'Idempotency-Key is required')
    return this.tx(() => {
      const hash = sha256Json(ref.body)
      const existing = this.getIdempotencyResult<T>(actor, projectId, operation, ref)
      if (existing !== undefined) return existing
      const result = fn()
      this.db.prepare(
        `INSERT INTO idempotency (actor_id, project_id, operation, key, body_hash, result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(actor.id, projectId, operation, ref.key, hash, JSON.stringify(result), nowIso())
      return result
    })
  }

  private emit(projectId: string, issueId: string | null, runId: string | null, type: string, data: unknown): void {
    this.db.prepare(
      'INSERT INTO events (project_id, issue_id, run_id, type, data, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(projectId, issueId, runId, type, JSON.stringify(data), nowIso())
  }

  private maybeIssue(id: Id): Issue | null {
    const row = this.db.prepare('SELECT * FROM issues WHERE id = ?').get(id)
    return row ? this.mapIssue(row) : null
  }

  private assertRequiredProfileEnabled(profileId: Id): void {
    if (this.getProfile(profileId).disabled) {
      throw new DomainError(ErrorCode.conflict, 'Required dispatch Profile is disabled', { profileId })
    }
  }

  private requireIssueVersion(id: Id, expected: number): Issue {
    const issue = this.getIssue(id)
    if (issue.version !== expected) {
      throw new DomainError(ErrorCode.versionConflict, 'Issue version is stale', { expected, actual: issue.version })
    }
    return issue
  }

  private issueGeneration(id: Id): number {
    const row = this.db.prepare('SELECT generation FROM issues WHERE id = ?').get(id)
    if (!row) throw new DomainError(ErrorCode.notFound, 'Issue not found')
    return asInt(row.generation)
  }

  private advanceIssue(id: Id, status: IssueStatus, now: string): void {
    this.db.prepare(
      `UPDATE issues SET status = ?, version = version + 1, generation = generation + 1, updated_at = ? WHERE id = ?`,
    ).run(status, now, id)
  }

  private assertExecutionPolicy(input: { accessMode?: unknown; attendance?: unknown; isolationRequirement?: unknown }): void {
    if (input.isolationRequirement === 'full') {
      throw new DomainError(ErrorCode.invalidInput, "isolationRequirement 'full' is no longer supported; workers always run trusted-host")
    }
    for (const [value, choices, name] of [
      [input.accessMode, ['read-only', 'workspace-write'], 'accessMode'],
      [input.attendance, ['manual', 'bounded-unattended'], 'attendance'],
      [input.isolationRequirement, ['trusted-host'], 'isolationRequirement'],
    ] as const) {
      if (value !== undefined && !choices.includes(value as never)) {
        throw new DomainError(ErrorCode.invalidInput, `Invalid ${name}`)
      }
    }
  }

  private tryClaim(actor: Actor, issue: Issue, profile: Profile, options: ClaimOptions): Claim | null {
    if (issue.dispatch.mode === 'require' && issue.dispatch.profileId !== profile.id) return null
    const project = this.getProject(issue.projectId)
    if (project.archivedAt !== null) return null
    const admission = this.storageAdmissions?.get(issue.id)
    if (this.storageAdmissions !== null && this.storageAdmissionFailure(admission)) return null
    const config = resolveProfileConfig({}, profile)
    const configObject = JSON.parse(config.configJson) as Record<string, unknown>
    const harness = getHarness(config.harnessId)
    if (harness && harness.protocol !== 'dsh' && configObject.command === undefined) configObject.command = [...harness.command]
    if (configObject.maxAccessMode === 'read-only' && issue.accessMode !== 'read-only') return null
    if (configObject.maxAttendance === 'manual' && issue.attendance === 'bounded-unattended') return null
    if (issue.isolationRequirement === 'full') return null
    const snapshot: ExecutionSnapshot = {
      schemaVersion: 1, harnessId: config.harnessId, adapterVersion: harness?.protocol === 'dsh' ? '0.1.7-alpha.2' : CLI_ADAPTER_VERSION, config: configObject,
      accessMode: issue.accessMode ?? 'workspace-write', attendance: issue.attendance ?? 'manual',
      isolationRequirement: issue.isolationRequirement ?? 'trusted-host', capacityKey: config.providerRef,
      boundaryMode: harness?.protocol === 'dsh' ? 'native-tools' : 'trusted-host',
      sourceSelection: { kind: project.kind, baseRef: admission?.sourceRef ?? options.baseRef ?? null },
    }
    const now = nowIso()
    const runId = newId()
    const generation = this.issueGeneration(issue.id) + 1
    const attemptRow = this.db.prepare('SELECT COALESCE(MAX(attempt), 0) AS attempt FROM runs WHERE issue_id = ?').get(issue.id)
    const attempt = asInt(attemptRow?.attempt) + 1
    const updated = this.db.prepare(
      `UPDATE issues
       SET status = 'starting', version = version + 1, generation = ?, current_run_id = ?, updated_at = ?
       WHERE id = ? AND status = 'queued' AND generation = ?`,
    ).run(generation, runId, now, issue.id, generation - 1)
    if (Number(updated.changes) === 0) return null
    const workspacePath = options.workspacePath ?? project.rootPath
    try {
      this.db.prepare(
        `INSERT INTO runs (
          id, issue_id, attempt, status, profile_id, profile_revision, provider_ref, model_id, reasoning_effort,
          session_id, workspace_path, base_ref, generation, claimed_by, started_at, ended_at, execution_snapshot
        ) VALUES (?, ?, ?, 'starting', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?)`,
      ).run(
        runId,
        issue.id,
        attempt,
        profile.id,
        profile.revision,
        profile.providerRef,
        profile.modelId,
        profile.reasoningEffort,
        workspacePath,
        admission?.sourceRef ?? options.baseRef ?? null,
        generation,
        actor.id,
        JSON.stringify(snapshot),
      )
      if (admission) this.db.prepare(`INSERT INTO storage_reservations
        (run_id, generation, bytes, remaining_bytes, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(runId, generation, admission.requiredBytes, admission.requiredBytes, now)
    } catch (error) {
      if (isUniqueViolation(error)) return null
      throw error
    }
    this.emit(issue.projectId, issue.id, runId, 'issue.claimed', {
      runId,
      generation,
      profileId: profile.id,
      attempt,
    })
    return {
      issue: this.getIssue(issue.id),
      run: this.getRun(runId).run,
      generation,
    }
  }

  private requireLiveClaim(runId: Id, expectedGeneration: number): { run: Run; issue: Issue } {
    const detail = this.getRun(runId)
    const run = detail.run
    const issue = this.getIssue(run.issueId)
    const generation = this.issueGeneration(issue.id)
    if (generation !== expectedGeneration || detail.facts.generation !== expectedGeneration) {
      throw new DomainError(ErrorCode.lateResult, 'Run generation does not match the current claim', {
        expectedGeneration,
        issueGeneration: generation,
        runGeneration: detail.facts.generation,
      })
    }
    if (issue.currentRunId !== run.id) {
      throw new DomainError(ErrorCode.lateResult, 'Run is not the current claim')
    }
    if (TERMINAL_RUN.has(run.status) || TERMINAL_ISSUE.has(issue.status)) {
      throw new DomainError(ErrorCode.lateResult, 'Run is no longer active')
    }
    return { run, issue }
  }

  private dependenciesOf(issueId: Id): string[] {
    return this.db.prepare('SELECT depends_on FROM issue_dependencies WHERE issue_id = ?').all(issueId).map((row) => asText(row.depends_on))
  }

  private allDependencyEdges(): Map<string, string[]> {
    const edges = new Map<string, string[]>()
    for (const row of this.db.prepare('SELECT id FROM issues').all()) {
      edges.set(asText(row.id), [])
    }
    for (const row of this.db.prepare('SELECT issue_id, depends_on FROM issue_dependencies').all()) {
      const list = edges.get(asText(row.issue_id)) ?? []
      list.push(asText(row.depends_on))
      edges.set(asText(row.issue_id), list)
    }
    return edges
  }

  private assertAcyclic(issueId: string, dependsOn: readonly string[]): void {
    if (dependsOn.includes(issueId)) {
      throw new DomainError(ErrorCode.circularDependency, 'An issue cannot depend on itself')
    }
    const edges = this.allDependencyEdges()
    edges.set(issueId, [...dependsOn])
    if (hasDependencyCycle(edges)) {
      throw new DomainError(ErrorCode.circularDependency, 'Issue dependencies form a cycle')
    }
  }

  private dependenciesSatisfied(dependsOn: readonly string[]): boolean {
    const edges = this.allDependencyEdges()
    if (hasDependencyCycle(edges)) {
      throw new DomainError(ErrorCode.circularDependency, 'Issue dependencies form a cycle')
    }
    for (const depId of dependsOn) {
      const dep = this.maybeIssue(depId)
      if (!dep || dep.status !== 'accepted') return false
      if (dep.acceptedDeliveryId) {
        const delivery = this.getDelivery(dep.acceptedDeliveryId)
        if (delivery.files.length > 0 && dep.applied === null) return false
      }
    }
    return true
  }

  private unblockDependents(acceptedId: Id): void {
    const dependents = this.db.prepare('SELECT issue_id FROM issue_dependencies WHERE depends_on = ?').all(acceptedId)
    for (const row of dependents) {
      const issue = this.getIssue(asText(row.issue_id))
      if (issue.status !== 'blocked') continue
      if (this.dependenciesSatisfied(issue.dependsOn)) {
        const now = nowIso()
        this.db.prepare(
          `UPDATE issues SET status = 'queued', version = version + 1, updated_at = ? WHERE id = ? AND status = 'blocked'`,
        ).run(now, issue.id)
        this.emit(issue.projectId, issue.id, null, 'issue.unblocked', { acceptedDependency: acceptedId })
      }
    }
  }

  private getActiveEvaluation(issueId: Id): Evaluation | null {
    const row = this.db.prepare('SELECT * FROM evaluations WHERE issue_id = ? AND active = 1').get(issueId)
    return row ? this.mapEvaluation(row) : null
  }

  private assertWorkspaceKind(kind: string): void {
    if (kind !== 'git' && kind !== 'files') throw new DomainError(ErrorCode.invalidInput, 'Invalid workspace kind')
  }

  private assertProfileInput(input: CreateProfileInput): void {
    if (!input.name.trim()) throw new DomainError(ErrorCode.invalidInput, 'Profile name is required')
    // Harness completeness (providerRef/modelId for dsh) is enforced by resolveProfileConfig.
    if (!input.avatarPresetId?.trim()) {
      throw new DomainError(ErrorCode.invalidInput, 'Profile configuration is incomplete')
    }
  }

  private assertIssueInput(input: DomainIssueInput): void {
    if (!input.title.trim()) throw new DomainError(ErrorCode.invalidInput, 'Issue title is required')
    if (input.dispatch.mode !== 'require' && input.dispatch.mode !== 'auto') {
      throw new DomainError(ErrorCode.invalidInput, 'Invalid dispatch mode')
    }
  }

  private assertDelivery(input: DeliveryInput): void {
    if (input.id !== undefined && !/^[a-f0-9-]{36}$/i.test(input.id)) {
      throw new DomainError(ErrorCode.invalidInput, 'Delivery id must be a UUID')
    }
    if (!input.summary.trim()) throw new DomainError(ErrorCode.invalidInput, 'Delivery summary is required')
    if (!input.manifestSha256.trim()) throw new DomainError(ErrorCode.invalidInput, 'manifestSha256 is required')
    if (!Array.isArray(input.files) || !Array.isArray(input.evidence)) {
      throw new DomainError(ErrorCode.invalidInput, 'Delivery files and evidence must be arrays')
    }
  }

  private assertDeliveryInScope(issue: Issue, delivery: Delivery): void {
    const outside = delivery.files.filter((file) => {
      const path = assertRelativeFilePath(file.path)
      return (issue.readOnlyPaths ?? []).some((scope) => pathMatches(path, scope)) ||
        ((issue.ownedPaths?.length ?? 0) > 0 && !issue.ownedPaths!.some((scope) => pathMatches(path, scope)))
    }).map((file) => file.path)
    if (outside.length > 0) throw new DomainError(ErrorCode.conflict, 'Delivery changes files outside the issue scope', { files: outside })
  }

  private assertAnswers(items: PendingQuestionItem[], answers: Record<string, string>): void {
    for (const item of items) {
      if (item.required && !(answers[item.id] ?? '').trim()) {
        throw new DomainError(ErrorCode.invalidInput, `Answer required for ${item.id}`)
      }
    }
  }

  private mapProject(row: Row): Project {
    return {
      id: asText(row.id),
      name: asText(row.name),
      kind: asText(row.kind) as Project['kind'],
      rootPath: asText(row.root_path),
      targetBranch: asTextOrNull(row.target_branch),
      verificationCommand: asTextOrNull(row.verification_command),
      version: asInt(row.version),
      archivedAt: asTextOrNull(row.archived_at),
      createdAt: asText(row.created_at),
    }
  }

  private mapProfile(row: Row): Profile {
    const providerRef = asText(row.provider_ref)
    const modelId = asText(row.model_id)
    const reasoningEffort = asTextOrNull(row.reasoning_effort)
    const storedConfig = asTextOrNull(row.config_json)
    const parsedConfig = parseHarnessObject(storedConfig)
    const config = hasHarnessConfig(parsedConfig) ? parsedConfig : null
    const configReasoning = config ? harnessTextOrNull(config.reasoningEffort) : undefined
    return {
      id: asText(row.id),
      name: asText(row.name),
      avatarPresetId: asText(row.avatar_preset_id),
      harnessId: asTextOrNull(row.harness_id) ?? DEFAULT_HARNESS_ID,
      // Profiles written before harness support keep working: a missing or empty config is rebuilt
      // from the ACP columns, and a stored config stays authoritative for the fields it carries.
      configJson: config ? (storedConfig as string).trim() : JSON.stringify({ providerRef, modelId, reasoningEffort }),
      providerRef: (config ? harnessText(config.providerRef) : undefined) ?? providerRef,
      modelId: (config ? harnessText(config.modelId) : undefined) ?? modelId,
      reasoningEffort: configReasoning === undefined ? reasoningEffort : configReasoning,
      revision: asInt(row.revision),
      version: asInt(row.version),
      disabled: asInt(row.disabled) === 1,
      createdAt: asText(row.created_at),
    }
  }

  private mapIssue(row: Row): Issue {
    const id = asText(row.id)
    return {
      id,
      projectId: asText(row.project_id),
      title: asText(row.title),
      description: asText(row.description),
      acceptanceCriteria: parseJson<string[]>(row.acceptance_criteria),
      dispatch: {
        mode: asText(row.dispatch_mode) as Issue['dispatch']['mode'],
        profileId: asTextOrNull(row.dispatch_profile_id),
      },
      dependsOn: this.dependenciesOf(id),
      relatedIssues: parseJson<NonNullable<Issue['relatedIssues']>>(row.related_issues_json),
      ownedPaths: parseJson<string[]>(row.owned_paths),
      readOnlyPaths: parseJson<string[]>(row.read_only_paths),
      accessMode: asText(row.access_mode) as NonNullable<Issue['accessMode']>,
      attendance: asText(row.attendance) as NonNullable<Issue['attendance']>,
      isolationRequirement: asText(row.isolation_requirement) as NonNullable<Issue['isolationRequirement']>,
      references: parseJson<string[]>(row.references_json),
      attachments: this.attachmentsOf(id),
      requesterRef: asText(row.requester_ref),
      clientRequestId: asTextOrNull(row.client_request_id),
      status: asText(row.status) as IssueStatus,
      version: asInt(row.version),
      currentRunId: asTextOrNull(row.current_run_id),
      acceptedDeliveryId: asTextOrNull(row.accepted_delivery_id),
      applied: row.applied_at !== null && row.applied_at !== undefined
        ? { at: asText(row.applied_at), revision: asTextOrNull(row.applied_revision) }
        : null,
      createdAt: asText(row.created_at),
      updatedAt: asText(row.updated_at),
    }
  }

  private mapRun(row: Row): Run {
    return {
      id: asText(row.id),
      issueId: asText(row.issue_id),
      attempt: asInt(row.attempt),
      status: asText(row.status) as RunStatus,
      profileId: asText(row.profile_id),
      profileRevision: asInt(row.profile_revision),
      providerRef: asText(row.provider_ref),
      modelId: asText(row.model_id),
      reasoningEffort: asTextOrNull(row.reasoning_effort),
      sessionId: asTextOrNull(row.session_id),
      workspacePath: asText(row.workspace_path),
      baseRef: asTextOrNull(row.base_ref),
      startedAt: asTextOrNull(row.started_at),
      endedAt: asTextOrNull(row.ended_at),
      executionSnapshot: row.execution_snapshot ? parseJson<ExecutionSnapshot>(row.execution_snapshot) : null,
      inputBinding: row.input_binding ? parseJson<RunInputBinding>(row.input_binding) : null,
    }
  }

  private mapDelivery(row: Row): Delivery {
    return {
      id: asText(row.id),
      issueId: asText(row.issue_id),
      runId: asText(row.run_id),
      profileId: asText(row.profile_id),
      profileRevision: asInt(row.profile_revision),
      summary: asText(row.summary),
      finalResponse: asTextOrNull(row.final_response),
      files: parseJson<FileChange[]>(row.files),
      evidence: parseJson<Evidence[]>(row.evidence),
      manifestSha256: asText(row.manifest_sha256),
      createdAt: asText(row.created_at),
    }
  }

  private mapCheckpoint(row: Row): RunCheckpoint {
    return { id: asText(row.id), issueId: asText(row.issue_id), runId: asText(row.run_id),
      baseRef: asTextOrNull(row.base_ref), manifestSha256: asText(row.manifest_sha256),
      files: parseJson<FileChange[]>(row.files), reason: asText(row.reason), createdAt: asText(row.created_at) }
  }

  private mapEvaluation(row: Row): Evaluation {
    return {
      id: asText(row.id),
      issueId: asText(row.issue_id),
      deliveryId: asTextOrNull(row.delivery_id),
      runId: asText(row.run_id),
      profileId: asText(row.profile_id),
      profileRevision: asInt(row.profile_revision),
      score: asInt(row.score),
      comment: asText(row.comment),
      revision: asInt(row.revision),
      active: asInt(row.active) === 1,
      evaluatorRef: asTextOrNull(row.evaluator_ref),
      createdAt: asText(row.created_at),
    }
  }

  private mapEvent(row: Row): IssueEvent {
    return {
      sequence: asInt(row.sequence),
      projectId: asText(row.project_id),
      issueId: asTextOrNull(row.issue_id),
      runId: asTextOrNull(row.run_id),
      type: asText(row.type),
      data: JSON.parse(asText(row.data)) as unknown,
      createdAt: asText(row.created_at),
    }
  }

  private mapComment(row: Row): IssueComment {
    return {
      id: asText(row.id),
      issueId: asText(row.issue_id),
      text: asText(row.text),
      author: asText(row.author),
      createdAt: asText(row.created_at),
      delivered: asInt(row.delivered) === 1,
    }
  }

  private mapQuestion(row: Row): PendingQuestion {
    return {
      id: asText(row.id),
      runId: asText(row.run_id),
      issueId: asText(row.issue_id),
      createdAt: asText(row.created_at),
      questions: parseJson<PendingQuestionItem[]>(row.items),
      answeredAt: asTextOrNull(row.answered_at),
      answers: row.answers === null ? null : parseJson<Record<string, string>>(row.answers),
    }
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE
  return Math.min(Math.max(1, Math.floor(limit)), 200)
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message)
}
