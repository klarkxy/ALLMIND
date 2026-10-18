import { dirname, isAbsolute, relative } from 'node:path'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type {
  CreateIssueInput,
  CreateProfileInput,
  CreateProjectInput,
  Id,
  SchedulerSettings,
  UpdateIssuePlanInput,
  StoragePolicy,
  Project,
  Profile,
  ProjectTargetInspection,
  Issue,
  IssueStatus,
  RunSummary,
  WorkspaceKind,
} from '@allmind/contracts'
import { resolveProfileConfig, type DomainIssueInput, type DomainService, type IdempotencyRef, type IssueAttachmentBytes } from '@allmind/plugin-domain'
import { DEFAULT_HARNESS_ID, getHarness, HARNESSES } from '@allmind/contracts'
import AllmindDomain from '@allmind/plugin-domain/plugin'
import { type DshAcpExecutor } from '@allmind/plugin-runtime-dsh'
import AllmindHarnessDsh from '@allmind/plugin-runtime-dsh/plugin'
import { ApplicationError, RunSupervisor, buildRunSummary, classifyFailure, nextActionsForIssue, type ExecutorProbeReport } from '@allmind/plugin-scheduler'
import { Git, isExcludedDirectoryName, isSensitivePath } from '@allmind/plugin-workspace'
import AllmindScheduler from '@allmind/plugin-scheduler/plugin'
import AllmindWorkspace from '@allmind/plugin-workspace/plugin'
import type { Actor as AuthActor } from './auth.js'
import { readIssueContext, searchIssueSummaries } from './context-read.js'

export { ApplicationError }

export interface OperationContext {
  actor: AuthActor
  idempotencyKey: string | null
  /** Original agent input, before defaults derived from mutable issue state. */
  idempotencyBody?: unknown
}

export interface OperationInvoker {
  invoke(operation: string, input: Record<string, unknown>, context: OperationContext): Promise<unknown>
}

/** The plugin-provided services the application dispatches every operation through. */
export interface ApplicationServices {
  domain: DomainService
  supervisor: RunSupervisor
  dataRoot: string
  /**
   * Close the database and release the data-root claim. Called only when the
   * shutdown could confirm every worker process range exited.
   */
  release(): Promise<void>
  /**
   * Keep the data-root claim for the rest of the process. A second service must
   * not be allowed to recover the database while a worker range may still live.
   */
  retain(): void
}


function text(input: Record<string, unknown>, key: string): string {
  const value = input[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ApplicationError('invalid_input', 400, `${key} must be a nonempty string`)
  }
  return value
}

function number(input: Record<string, unknown>, key: string): number {
  const value = input[key]
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ApplicationError('invalid_input', 400, `${key} must be an integer`)
  }
  return value
}

const pathKey = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value

const WORK_DONE: ReadonlySet<string> = new Set([
  'awaiting_review', 'accepted', 'failed', 'cancelled', 'recovery_required',
])

/** Equal to or a descendant of `root`, after platform case-normalization. */
function pathInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(pathKey(root), pathKey(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel))
}

/**
 * Directory exclusions apply to files captures and new Git files. Git files
 * already tracked on the target branch need a baseline check instead.
 */
function excludedOwnedDirectory(path: string): string | null {
  if (typeof path !== 'string') return null
  return path.split('/').slice(0, -1).find((name) => isExcludedDirectoryName(name)) ?? null
}

const REFERENCE_LIMIT = 20
const ATTACHMENT_LIMIT = 50
const ATTACHMENT_MAX_BYTES = 1_048_576
const ATTACHMENT_TOTAL_MAX_BYTES = 8_388_608

/** Attachment names become relative paths under the run's .allmind-refs/ directory. */
function attachmentName(value: unknown): string {
  const fail = (why: string): never => {
    throw new ApplicationError('invalid_attachment', 400, `Attachment name "${typeof value === 'string' ? value : String(value)}" ${why}`)
  }
  if (typeof value !== 'string') return fail('must be a string')
  const name = value.replaceAll('\\', '/')
  if (name.split('/')[0]?.toLowerCase() === '.context') fail('uses the reserved .context directory')
  if (name.length === 0) fail('must not be empty')
  if (name.length > 200) fail('must be at most 200 characters')
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) fail('must be a relative path')
  for (const segment of name.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') fail('must not contain empty, . or .. segments')
    if (/[<>:"|?*\u0000-\u001f\u007f]/.test(segment)) fail('must not contain <>:"|?* or control characters')
    if (/[. ]$/.test(segment)) fail('must not end a segment with a space or dot')
  }
  return name
}

export class AllmindApplication implements OperationInvoker {
  readonly domain: DomainService
  readonly supervisor: RunSupervisor
  private registrationQueue: Promise<unknown> = Promise.resolve()
  private readonly operations = new Set<Promise<unknown>>()
  private stopping = false
  private closing: Promise<void> | null = null

  /**
   * Compose the plugin stack privately and open the application on it. This is
   * the path embedders take — the tests and the data-root lease contender — and
   * it builds the same services the HTTP service consumes from the launch
   * profile, so both paths exercise one wiring.
   */
  static async open(dataRoot: string, runtime?: DshAcpExecutor): Promise<AllmindApplication> {
    const ctx = new Context()
    try {
      // The harness loads first so an embedder can substitute a controlled
      // executor before the scheduler resolves one.
      await ctx.plugin(AllmindHarnessDsh, {})
      if (runtime) {
        const harness = ctx.get('allmind.harness.dsh')
        if (!harness) throw new Error('allmind.harness.dsh is unavailable')
        harness.override(runtime)
      }
      await ctx.plugin(AllmindDomain, { dataRoot })
      await ctx.plugin(AllmindWorkspace, { dataRoot })
      await ctx.plugin(AllmindScheduler, { dataRoot })
    } catch (error) {
      await ctx.fiber.dispose().catch(() => {})
      throw error
    }
    const lease = ctx.get('allmind.dataRoot')
    const domain = ctx.get('allmind.domain')
    const supervisor = ctx.get('allmind.scheduler')
    if (!lease) throw new Error('allmind.dataRoot is unavailable')
    if (!domain) throw new Error('allmind.domain is unavailable')
    if (!supervisor) throw new Error('allmind.scheduler is unavailable')
    return new AllmindApplication({
      domain,
      supervisor,
      dataRoot: lease.dataRoot,
      retain: () => lease.retain(),
      release: () => ctx.fiber.dispose(),
    })
  }

  /** Bind an application to services a surrounding context already provides. */
  static fromServices(services: ApplicationServices): AllmindApplication {
    return new AllmindApplication(services)
  }

  private constructor(private readonly services: ApplicationServices) {
    this.domain = services.domain
    this.supervisor = services.supervisor
  }

  get dataRoot(): string { return this.services.dataRoot }

  start(): void {
    this.supervisor.start()
  }

  async close(): Promise<void> {
    this.stopping = true
    this.closing ??= (async () => {
      let failure: unknown
      try { await this.supervisor.stop() } catch (error) { failure = error }
      // In-flight operations may outlive an HTTP client. Keep both the database
      // and the process lease until accepted work settles.
      await Promise.allSettled([...this.operations])
      // Keep the process-lifetime lease if range shutdown failed. Releasing it
      // would let a second service recover the database while an old Job may live.
      if (failure) {
        this.services.retain()
        throw failure
      }
      await this.services.release()
    })()
    await this.closing
  }

  private perform<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(new ApplicationError('service_stopping', 503, 'ALLMIND is stopping'))
    const operation = Promise.resolve().then(work)
    this.operations.add(operation)
    void operation.finally(() => this.operations.delete(operation)).catch(() => {})
    return operation
  }

  /**
   * Read-only verdict for a candidate project target: existence, overlap with
   * registered projects and the service data directory, and (unless kind is
   * 'files') git repository and branch state. Create/update fail with the code
   * of the first reported problem.
   */
  private async inspectProjectTarget(
    query: { rootPath: string; kind?: WorkspaceKind | undefined; targetBranch?: string | undefined },
    excludeProjectId?: Id,
  ): Promise<ProjectTargetInspection> {
    const problems: ProjectTargetInspection['problems'] = []
    const inspection: ProjectTargetInspection = {
      ok: false,
      rootPath: query.rootPath,
      exists: false,
      isDirectory: false,
      git: null,
      overlaps: [],
      dataDirOverlap: false,
      problems,
    }
    if (!isAbsolute(query.rootPath)) {
      problems.push({ code: 'path_not_absolute', message: 'Project path must be absolute' })
      return inspection
    }
    const rootPath = await realpath(query.rootPath).catch(() => query.rootPath)
    inspection.rootPath = rootPath
    const stats = await stat(rootPath).catch(() => null)
    inspection.exists = stats !== null
    inspection.isDirectory = stats?.isDirectory() ?? false
    if (stats === null) problems.push({ code: 'path_missing', message: 'Project path does not exist' })
    else if (!stats.isDirectory()) problems.push({ code: 'not_directory', message: 'Project path must be a directory' })
    const dataPath = await realpath(this.dataRoot)
    inspection.dataDirOverlap = pathInsideRoot(dataPath, rootPath) || pathInsideRoot(rootPath, dataPath)
    if (inspection.dataDirOverlap) {
      problems.push({ code: 'data_dir_overlap', message: 'Project and service data directories must not overlap' })
    }
    for (const project of this.domain.listProjects().items) {
      if (project.id === excludeProjectId) continue
      const existing = await realpath(project.rootPath).catch(() => project.rootPath)
      if (pathInsideRoot(existing, rootPath) || pathInsideRoot(rootPath, existing)) {
        inspection.overlaps.push({ projectId: project.id, name: project.name, rootPath: project.rootPath })
      }
    }
    if (inspection.overlaps.length > 0) {
      problems.push({ code: 'target_overlap', message: 'This target overlaps a registered project; use that project' })
    }
    if (query.kind !== 'files' && inspection.isDirectory) {
      const git = new Git(this.supervisor.workspace.gitBin, rootPath)
      const repo = await git.run(['rev-parse', '--is-inside-work-tree'], { allowFailure: true })
      const isRepository = repo.code === 0 && repo.stdout.trim() === 'true'
      const gitInfo: ProjectTargetInspection['git'] & object = {
        isRepository,
        currentBranch: null,
        branches: [],
        targetBranchExists: null,
      }
      if (isRepository) {
        const head = await git.run(['symbolic-ref', '--short', '-q', 'HEAD'], { allowFailure: true })
        gitInfo.currentBranch = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : null
        const refs = await git.run(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { allowFailure: true })
        if (refs.code === 0) {
          gitInfo.branches = refs.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 50)
        }
      }
      const targetBranch = query.targetBranch?.trim()
      if (targetBranch) {
        const invalid = targetBranch.startsWith('-') ||
          (await git.run(['check-ref-format', '--branch', targetBranch], { allowFailure: true })).code !== 0
        if (invalid) problems.push({ code: 'branch_name_invalid', message: `Invalid branch name: ${targetBranch}` })
        else if (isRepository) {
          const found = await git.run(['rev-parse', '--verify', '--quiet', `refs/heads/${targetBranch}`], { allowFailure: true })
          gitInfo.targetBranchExists = found.code === 0
          if (!gitInfo.targetBranchExists && query.kind === 'git') {
            problems.push({ code: 'target_branch_missing', message: `Local branch does not exist: ${targetBranch}` })
          }
        }
      }
      inspection.git = gitInfo
      if (query.kind === 'git' && !isRepository) {
        problems.push({ code: 'not_git_repository', message: 'Project path must be an initialized git work tree' })
      }
    }
    inspection.ok = problems.length === 0
    return inspection
  }

  /** First reported problem becomes the error. */
  private throwOnTargetProblems(inspection: ProjectTargetInspection): void {
    const problems: Record<ProjectTargetInspection['problems'][number]['code'], [string, number]> = {
      path_not_absolute: ['invalid_path', 400],
      path_missing: ['invalid_path', 400],
      not_directory: ['invalid_path', 400],
      data_dir_overlap: ['invalid_path', 400],
      target_overlap: ['target_overlap', 409],
      not_git_repository: ['not_git_repository', 400],
      target_branch_missing: ['target_branch_missing', 400],
      branch_name_invalid: ['branch_name_invalid', 400],
    }
    const problem = inspection.problems[0]
    if (problem) {
      const [code, status] = problems[problem.code] ?? ['invalid_path', 400]
      throw new ApplicationError(code, status, problem.message)
    }
  }

  /** Queued inspection that throws on problems; returns the canonical root path. */
  private requireProjectTarget(
    target: { rootPath: string; kind?: WorkspaceKind; targetBranch?: string | null },
    excludeProjectId?: Id,
  ): Promise<string> {
    const pending = this.registrationQueue.catch(() => {}).then(async () => {
      const inspection = await this.inspectProjectTarget(
        { rootPath: target.rootPath, kind: target.kind, targetBranch: target.targetBranch ?? undefined },
        excludeProjectId,
      )
      this.throwOnTargetProblems(inspection)
      return inspection.rootPath
    })
    this.registrationQueue = pending
    return pending
  }

  private createProject(actor: { kind: 'operator'; id: string }, input: CreateProjectInput, idempotency?: IdempotencyRef) {
    const pending = this.registrationQueue.catch(() => {}).then(async () => {
      // A concurrent duplicate passes the pre-queue replay check and reaches
      // the queue second; replay the stored result instead of reporting the
      // first registration as an overlap.
      if (idempotency) {
        const existing = this.domain.getIdempotencyResult<Project>(actor, '', 'project.create', idempotency)
        if (existing !== undefined) return existing
      }
      const inspection = await this.inspectProjectTarget(
        {
          rootPath: typeof input.rootPath === 'string' ? input.rootPath : '',
          kind: input.kind === 'git' || input.kind === 'files' ? input.kind : undefined,
          targetBranch: typeof input.targetBranch === 'string' ? input.targetBranch : undefined,
        },
        undefined,
      )
      this.throwOnTargetProblems(inspection)
      return this.domain.createProject(actor, { ...input, rootPath: inspection.rootPath }, idempotency)
    })
    this.registrationQueue = pending
    return pending
  }

  /**
   * Turn the wire references/attachments into canonical domain payloads.
   * References are realpath'd paths the worker may read; attachment bytes are
   * read here so the domain transaction stores immutable copies. Rejections
   * carry their own error codes so callers can tell a bad path from a bad file.
   */
  private async resolveIssueAssets(input: Record<string, unknown>): Promise<{
    references: string[]
    attachments: IssueAttachmentBytes[]
  }> {
    const dataPath = await realpath(this.dataRoot)
    const references: string[] = []
    if (input.references !== undefined) {
      if (!Array.isArray(input.references) || input.references.length > REFERENCE_LIMIT) {
        throw new ApplicationError('invalid_reference', 400, `references must be an array of at most ${REFERENCE_LIMIT} absolute paths`)
      }
      const home = await realpath(homedir()).catch(() => homedir())
      const seen = new Set<string>()
      for (const value of input.references) {
        if (typeof value !== 'string' || !isAbsolute(value)) {
          throw new ApplicationError('invalid_reference', 400, `Reference must be an absolute path: ${String(value)}`)
        }
        const real = await realpath(value).catch(() => {
          throw new ApplicationError('invalid_reference', 400, `Reference does not exist: ${value}`)
        })
        if (dirname(real) === real) {
          throw new ApplicationError('invalid_reference', 400, `Reference must not be a filesystem root: ${value}`)
        }
        if (pathInsideRoot(real, home) && pathInsideRoot(home, real)) {
          throw new ApplicationError('invalid_reference', 400, `Reference must not be the user home directory: ${value}`)
        }
        if (pathInsideRoot(dataPath, real) || pathInsideRoot(real, dataPath)) {
          throw new ApplicationError('invalid_reference', 400, `Reference must not overlap the service data directory: ${value}`)
        }
        const key = pathKey(real)
        if (!seen.has(key)) {
          seen.add(key)
          references.push(real)
        }
      }
    }
    const attachments: IssueAttachmentBytes[] = []
    if (input.attachments !== undefined) {
      if (!Array.isArray(input.attachments) || input.attachments.length > ATTACHMENT_LIMIT) {
        throw new ApplicationError('invalid_attachment', 400, `attachments must be an array of at most ${ATTACHMENT_LIMIT} entries`)
      }
      const seen = new Set<string>()
      let total = 0
      for (const entry of input.attachments) {
        const fail = (why: string): never => {
          throw new ApplicationError('invalid_attachment', 400, why)
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('Each attachment must be an object')
        const record = entry as Record<string, unknown>
        const name = attachmentName(record.name)
        const key = name.toLowerCase()
        if (seen.has(key)) fail(`Duplicate attachment name: ${name}`)
        seen.add(key)
        const hasContent = typeof record.content === 'string'
        const hasSource = typeof record.sourcePath === 'string' && record.sourcePath !== ''
        if (hasContent && hasSource) fail(`Attachment ${name} must set only one of content or sourcePath`)
        if (!hasContent && !hasSource) fail(`Attachment ${name} must set one of content or sourcePath`)
        let bytes: Uint8Array
        if (hasContent) {
          bytes = Buffer.from(record.content as string, 'utf8')
        } else {
          const source = record.sourcePath as string
          if (!isAbsolute(source)) fail(`Attachment ${name} sourcePath must be absolute: ${source}`)
          const real = await realpath(source).catch(() => {
            throw new ApplicationError('invalid_attachment', 400, `Attachment ${name} sourcePath does not exist: ${source}`)
          })
          if (!(await stat(real)).isFile()) fail(`Attachment ${name} sourcePath must be a regular file: ${source}`)
          if (pathInsideRoot(dataPath, real)) {
            fail(`Attachment ${name} sourcePath must not be inside the service data directory: ${source}`)
          }
          bytes = await readFile(real)
        }
        if (bytes.length > ATTACHMENT_MAX_BYTES) {
          fail(`Attachment ${name} exceeds the ${ATTACHMENT_MAX_BYTES / 1024} KiB attachment limit`)
        }
        total += bytes.length
        if (total > ATTACHMENT_TOTAL_MAX_BYTES) {
          fail(`Attachments exceed the ${ATTACHMENT_TOTAL_MAX_BYTES / (1024 * 1024)} MiB total limit`)
        }
        attachments.push({ name, bytes })
      }
    }
    return { references, attachments }
  }

  /** Local operator or local main agent only; tokens and workers never pass. */
  private requireManager(actor: AuthActor, what: string): void {
    if (actor.kind !== 'browser' && actor.kind !== 'agent') {
      throw new ApplicationError('permission_denied', 403, `Only the local operator or the local main agent can ${what}`)
    }
  }

  /** The cached result of the last profile.check probe for this profile. */
  profileCheck(profileId: string) {
    return this.supervisor.profileCheck(profileId) ?? null
  }

  private profileCheckStatus(report: ExecutorProbeReport, live: boolean): string {
    const stages = report.stages
    if (stages.program.status === 'missing' || stages.program.status === 'invalid') return 'executor_missing'
    if (stages.launch.status === 'failed') return 'not_launchable'
    if (stages.login.status === 'required') return 'login_required'
    if (stages.session.status === 'failed') return 'session_failed'
    if (stages.modelSelection.status === 'ambiguous') return 'model_ambiguous'
    if (stages.modelSelection.status === 'failed') return 'model_unavailable'
    if (stages.reasoning.status === 'failed') return 'effort_unsupported'
    if (live && stages.liveRequest.status === 'failed') return 'live_failed'
    return 'ready'
  }

  private probeVerifiedLevel(report: ExecutorProbeReport): string {
    const stages = report.stages
    if (stages.liveRequest.status === 'passed') return 'live_request'
    if (stages.modelSelection.status === 'passed') return 'model_selection'
    if (stages.session.status === 'passed') return 'session'
    if (stages.launch.status === 'passed') return 'launch'
    if (stages.program.status === 'found') return 'program'
    return 'none'
  }

  private guardPermission(actor: AuthActor, operation: string): void {
    if (actor.kind !== 'token') return
    const map: Record<string, string> = {
      'project.list': 'project.read', 'project.get': 'project.read', 'project.detail': 'project.read',
      'project.inspect': 'project.read',
      'project.create': 'project.create', 'project.update': 'project.control', 'project.archive': 'project.control',
      'profile.list': 'profile.read', 'profile.get': 'profile.read', 'profile.history': 'profile.read',
      'profile.create': 'profile.create', 'profile.update': 'profile.update', 'profile.copy': 'profile.create',
      'profile.detail': 'profile.read', 'profile.check': 'profile.read',
      'executor.list': 'profile.read', 'executor.probe': 'profile.read',
      'issue.list': 'issue.read', 'issue.get': 'issue.read', 'issue.create': 'issue.create',
      'issue.search': 'issue.read', 'issue.context': 'issue.read', 'issue.work': 'issue.read',
      'issue.comment': 'issue.comment', 'issue.cancel': 'issue.cancel', 'issue.retry': 'issue.retry',
      'issue.accept': 'issue.accept', 'issue.rework': 'issue.rework', 'issue.evaluate': 'issue.evaluate',
      'issue.markApplied': 'issue.accept',
      'run.get': 'run.read', 'run.events': 'run.read', 'run.message': 'run.message',
      'question.answer': 'question.answer',
      'events.list': 'events.read',
      'scheduler.get': 'scheduler.read', 'scheduler.update': 'scheduler.write',
      'project.dispatch': 'project.read', 'project.pause': 'project.control', 'project.readiness': 'project.control',
      'issue.plan': 'issue.create', 'issue.checkpoints': 'issue.read', 'issue.resume': 'issue.retry',
      'run.checkpoint': 'issue.rework',
      'delivery.read': 'delivery.read',
    }
    const permission = map[operation]
    if (!permission || (!actor.permissions?.includes(permission) && !actor.permissions?.includes('*'))) {
      throw new ApplicationError('permission_denied', 403, 'This token cannot perform the requested action')
    }
  }

  private guardProject(actor: AuthActor, projectId: Id): void {
    if (actor.projectIds !== null && !actor.projectIds.includes(projectId)) {
      throw new ApplicationError('project_denied', 403, 'This client cannot access the project')
    }
  }

  private guardIssue(actor: AuthActor, issueId: Id): void {
    this.guardProject(actor, this.domain.getIssue(issueId).projectId)
  }

  private guardRun(actor: AuthActor, runId: Id): void {
    this.guardIssue(actor, this.domain.getRun(runId).run.issueId)
  }

  readDeliveryFile(actor: AuthActor, deliveryId: Id, path: string) {
    return this.perform(async () => {
      this.guardPermission(actor, 'delivery.read')
      const delivery = this.domain.getDelivery(deliveryId)
      this.guardIssue(actor, delivery.issueId)
      return this.supervisor.workspace.readDeliveryFile(deliveryId, path)
    })
  }

  readCheckpointFile(actor: AuthActor, checkpointId: Id, path: string) {
    return this.perform(async () => {
      this.guardPermission(actor, 'delivery.read')
      const checkpoint = this.domain.getCheckpoint(checkpointId)
      this.guardIssue(actor, checkpoint.issueId)
      return this.supervisor.workspace.readDeliveryFile(checkpoint.id, path)
    })
  }

  /**
   * Resolve the caller-supplied revision against the project target.
   * Git projects require a revision: it must resolve to a commit already on the
   * target branch, so the recorded SHA proves the delivery was committed where
   * dependents will be prepared from. Files projects take no revision.
   */
  private async resolveAppliedRevision(project: Project, revision: unknown): Promise<string | null> {
    if (project.kind === 'git') {
      if (typeof revision !== 'string' || revision.trim() === '' || revision.trim().startsWith('-')) {
        throw new ApplicationError('invalid_input', 400, 'revision is required for git projects')
      }
      const git = new Git(this.supervisor.workspace.gitBin, project.rootPath)
      const parsed = await git.run(['rev-parse', '--verify', `${revision.trim()}^{commit}`], { allowFailure: true })
      if (parsed.code !== 0) {
        throw new ApplicationError('invalid_revision', 409, `Revision does not resolve to a commit: ${revision}`)
      }
      const sha = parsed.stdout.trim()
      const ref = project.targetBranch ? `refs/heads/${project.targetBranch}` : 'HEAD'
      const ancestor = await git.run(['merge-base', '--is-ancestor', sha, ref], { allowFailure: true })
      if (ancestor.code !== 0) {
        throw new ApplicationError('invalid_revision', 409, `Commit ${sha} is not on the target branch ${ref}`)
      }
      return sha
    }
    if (revision !== undefined && revision !== null && revision !== '') {
      throw new ApplicationError('invalid_input', 400, 'revision is only accepted for git projects')
    }
    return null
  }

  reviewDeliveryFile(actor: AuthActor, deliveryId: Id, path: string): Promise<import('@allmind/plugin-workspace').DeliveryFileReview> {
    return this.perform(async () => {
      this.guardPermission(actor, 'delivery.read')
      const delivery = this.domain.getDelivery(deliveryId)
      this.guardIssue(actor, delivery.issueId)
      return this.supervisor.workspace.reviewDeliveryFile(deliveryId, path)
    })
  }

  private failureDiagnostic(runId: Id): string | null {
    const events = this.domain.latestRunEvents(runId, ['run.failed', 'run.recovery_required'])
    let latest: { diagnostic?: unknown } | null = null
    let sequence = -1
    for (const event of events.values()) {
      if (event.sequence > sequence) { sequence = event.sequence; latest = event.data as { diagnostic?: unknown } }
    }
    return typeof latest?.diagnostic === 'string' ? latest.diagnostic : null
  }

  /**
   * One row of the compact `status` view; also the blocker/failure/run slice
   * the wait and check snapshots reuse.
   */
  workItem(issue: Issue): {
    issueId: Id; projectId: Id; title: string; status: Issue['status']; version: number; done: boolean
    blocker: { reason: string; detail: string } | null
    failure: { category: string; retryable: boolean; nextAction: string; diagnostic: string | null } | null
    nextActions: string[]
    run: RunSummary | null
    latestDelivery: {
      deliveryId: Id; runId: Id; fileCount: number
      files: Array<{ path: string; kind: string }>; truncated: boolean; summary: string
    } | null
    applied: Issue['applied']
    evaluation: { score: number } | null
    needsInput: boolean
    pendingApprovals: number
    updatedAt: string
  } {
    const pending = this.domain.listPendingQuestions(issue.id)
    const runs = this.domain.listRuns(issue.id)
    const run = (issue.currentRunId ? runs.find((item) => item.id === issue.currentRunId) : undefined)
      ?? runs.at(-1) ?? null
    const decision = issue.status === 'queued' || issue.status === 'blocked'
      ? this.domain.getDispatchDecision(issue.id) : null
    const environmentBlocked = this.domain.getProjectDispatchState(issue.projectId).environmentBlock !== null
    let failure: { category: string; retryable: boolean; nextAction: string; diagnostic: string | null } | null = null
    if (issue.status === 'failed' || issue.status === 'recovery_required') {
      const diagnostic = run ? this.failureDiagnostic(run.id) : null
      const stderrTail = run
        ? this.domain.runEventTail(run.id, 'run.log', 3)
            .map((event) => (event.data as { text?: unknown }).text)
            .filter((item): item is string => typeof item === 'string')
            .join('')
        : null
      const classified = classifyFailure({ diagnostic, stderrTail, issueStatus: issue.status, environmentBlocked })
      failure = {
        category: classified.category,
        retryable: classified.retryable,
        nextAction: classified.nextAction,
        diagnostic: (diagnostic ?? (stderrTail || null))?.slice(0, 500) ?? null,
      }
    }
    const deliveries = this.domain.listDeliveries(issue.id)
    const delivery = deliveries.at(-1) ?? null
    const accepted = issue.acceptedDeliveryId
      ? deliveries.find((item) => item.id === issue.acceptedDeliveryId) ?? null : null
    const evaluations = this.domain.listEvaluations(issue.id)
    const evaluation = evaluations.find((item) => item.active) ?? evaluations.at(-1) ?? null
    return {
      issueId: issue.id,
      projectId: issue.projectId,
      title: issue.title,
      status: issue.status,
      version: issue.version,
      done: WORK_DONE.has(issue.status),
      blocker: decision ? { reason: decision.reason, detail: decision.detail } : null,
      failure,
      nextActions: nextActionsForIssue({
        status: issue.status,
        blocker: decision?.reason ?? null,
        retryable: failure?.retryable ?? null,
        applied: issue.applied !== null,
        hasFiles: (accepted?.files.length ?? 0) > 0,
        hasActiveEvaluation: evaluations.some((item) => item.active),
      }),
      run: run ? buildRunSummary(this.domain, run) : null,
      latestDelivery: delivery ? {
        deliveryId: delivery.id,
        runId: delivery.runId,
        fileCount: delivery.files.length,
        files: delivery.files.slice(0, 20).map((file) => ({ path: file.path, kind: file.kind })),
        truncated: delivery.files.length > 20,
        summary: delivery.summary.slice(0, 300),
      } : null,
      applied: issue.applied,
      evaluation: evaluation ? { score: evaluation.score } : null,
      needsInput: issue.status === 'needs_input' || pending.length > 0,
      pendingApprovals: pending.length,
      updatedAt: issue.updatedAt,
    }
  }

  /** Cap for inline delivery reads; tests can shrink it via env without an 8 MiB fixture. */
  private deliveryFileMaxBytes(): number {
    const configured = Number(process.env.ALLMIND_DELIVERY_FILE_MAX_BYTES)
    return Number.isFinite(configured) && configured > 0 ? Math.trunc(configured) : 8 * 1024 * 1024
  }

  private async assertDeliverableOwnedPaths(projectId: Id, paths: unknown): Promise<void> {
    if (!Array.isArray(paths)) return
    const excluded = paths.flatMap((path: unknown) => {
      if (typeof path !== 'string') return []
      const directory = excludedOwnedDirectory(path)
      return directory === null ? [] : [{ path, directory }]
    })
    if (excluded.length === 0) return
    const project = this.domain.getProject(projectId)
    const managed = new Set<string>()
    if (project.kind === 'git') {
      const git = new Git(this.supervisor.workspace.gitBin, project.rootPath)
      const ref = project.targetBranch ? `refs/heads/${project.targetBranch}` : 'HEAD'
      const commit = await git.text(['rev-parse', '--verify', `${ref}^{commit}`])
      const entries = await git.nulLines(['--literal-pathspecs', 'ls-tree', '-r', '-z', commit, '--',
        ...excluded.map(({ path }) => path.endsWith('/') ? path.slice(0, -1) : path)])
      for (const entry of entries) {
        const tab = entry.indexOf('\t')
        const mode = entry.slice(0, 6)
        const path = entry.slice(tab + 1)
        if (tab >= 0 && (mode === '100644' || mode === '100755') && !isSensitivePath(path)) {
          managed.add(pathKey(path))
        }
      }
    }
    for (const { path, directory } of excluded) {
      const key = pathKey(path)
      const tracked = path.endsWith('/') ? [...managed].some((file) => file.startsWith(key)) : managed.has(key)
      if (!tracked) {
        throw new ApplicationError('invalid_scope', 400,
          `Owned path ${path} is inside an excluded directory (${directory}) and has no deliverable baseline file`)
      }
    }
  }

  /**
   * Full frozen delivery file for the agent surface: bytes inline up to the
   * cap, base64 for binary content, and the pre-run baseline identity when
   * one was captured.
   */
  async deliveryFile(actor: AuthActor, issueId: Id, deliveryId: Id | null, path: string,
    encoding: 'utf8' | 'base64'): Promise<{
    deliveryId: Id; runId: Id; path: string; kind: string; size: number | null; sha256: string | null
    encoding: 'utf8' | 'base64'; content: string | null
    baseline: { sha256: string; size: number } | null; baseRef: string | null
  }> {
    return this.perform(async () => {
      this.guardPermission(actor, 'delivery.read')
      const issue = this.domain.getIssue(issueId)
      this.guardProject(actor, issue.projectId)
      const resolved = deliveryId
        ?? issue.acceptedDeliveryId
        ?? this.domain.listDeliveries(issueId).at(-1)?.id
      if (!resolved) throw new ApplicationError('not_found', 404, 'The issue has no delivery')
      const delivery = this.domain.getDelivery(resolved)
      if (delivery.issueId !== issueId) {
        throw new ApplicationError('not_found', 404, 'Delivery does not belong to the issue')
      }
      const { file, bytes } = await this.supervisor.workspace.deliveryFile(resolved, path)
      const max = this.deliveryFileMaxBytes()
      if (bytes && bytes.byteLength > max) {
        throw new ApplicationError('file_too_large', 413,
          `File exceeds the inline limit; use GET /api/v1/deliveries/${resolved}/files/${file.path}`)
      }
      let actual: 'utf8' | 'base64' = file.binary ? 'base64' : encoding
      let content: string | null = null
      if (bytes) {
        if (actual === 'utf8') {
          try {
            content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
          } catch {
            actual = 'base64'
          }
        }
        if (actual === 'base64') content = Buffer.from(bytes).toString('base64')
      }
      // A deleted file still has a baseline: it is what the run removed.
      const baseline = await this.supervisor.workspace.deliveryFileBaseline(resolved, file.path)
      return {
        deliveryId: resolved,
        runId: delivery.runId,
        path: file.path,
        kind: file.kind,
        size: file.size ?? (bytes ? bytes.byteLength : null),
        sha256: file.sha256,
        encoding: actual,
        content,
        baseline,
        baseRef: this.domain.getRun(delivery.runId).run.baseRef,
      }
    })
  }

  private idem(context: OperationContext, body: unknown): IdempotencyRef {
    if (!context.idempotencyKey) {
      throw new ApplicationError('idempotency_key_required', 400, 'Idempotency-Key is required')
    }
    return { key: context.idempotencyKey, body: context.idempotencyBody ?? body }
  }

  async invoke(operation: string, input: Record<string, unknown>, context: OperationContext): Promise<unknown> {
    return this.perform(() => this.invokeOpen(operation, input, context))
  }

  private async invokeOpen(operation: string, input: Record<string, unknown>, context: OperationContext): Promise<unknown> {
    this.guardPermission(context.actor, operation)
    const actor = { kind: 'operator' as const, id: context.actor.id }
    switch (operation) {
      case 'storage.get': {
        if (context.actor.kind !== 'browser') throw new ApplicationError('permission_denied', 403, 'Only the local operator can inspect service storage')
        return this.supervisor.workspace.ledger.status()
      }
      case 'storage.update': {
        if (context.actor.kind !== 'browser') throw new ApplicationError('permission_denied', 403, 'Only the local operator can edit storage policy')
        const policy = this.domain.saveStoragePolicy(actor, input as unknown as StoragePolicy)
        this.supervisor.workspace.ledger.setPolicy(policy)
        this.supervisor.wake()
        return this.supervisor.workspace.ledger.status()
      }
      case 'scheduler.get': {
        const projectId = typeof input.projectId === 'string' ? input.projectId : undefined
        if (projectId) this.guardProject(context.actor, projectId)
        if (!projectId && context.actor.projectIds !== null) {
          throw new ApplicationError('project_required', 400, 'Specify a project for scheduler access')
        }
        return this.domain.getSchedulerSnapshot(projectId)
      }
      case 'scheduler.update': {
        this.requireManager(context.actor, 'change service capacity')
        const settings = this.domain.updateSchedulerSettings(actor, input as unknown as Omit<SchedulerSettings, 'version'> & { expectedVersion: number })
        this.supervisor.wake()
        return settings
      }
      case 'project.dispatch': {
        const projectId = text(input, 'projectId')
        this.guardProject(context.actor, projectId)
        return this.domain.getProjectDispatchState(projectId)
      }
      case 'project.pause': {
        const projectId = text(input, 'projectId')
        this.guardProject(context.actor, projectId)
        if (typeof input.paused !== 'boolean') throw new ApplicationError('invalid_input', 400, 'paused must be a boolean')
        const state = this.domain.setProjectPaused(actor, projectId, input.paused, number(input, 'expectedVersion'))
        this.supervisor.wake()
        return state
      }
      case 'project.readiness': {
        const projectId = text(input, 'projectId')
        this.guardProject(context.actor, projectId)
        const result = await this.supervisor.checkProjectReadiness(projectId, number(input, 'expectedVersion'),
          input.profileId === undefined ? undefined : text(input, 'profileId'))
        this.supervisor.wake()
        return result
      }
      case 'project.list': {
        const result = this.domain.listProjects()
        return context.actor.projectIds === null ? result : {
          items: result.items.filter((project) => context.actor.projectIds?.includes(project.id)),
          nextCursor: null,
        }
      }
      case 'project.get': {
        const project = this.domain.getProject(text(input, 'projectId'))
        this.guardProject(context.actor, project.id)
        return project
      }
      case 'project.detail': {
        const project = this.domain.getProject(text(input, 'projectId'))
        this.guardProject(context.actor, project.id)
        return {
          project,
          dispatch: this.domain.getProjectDispatchState(project.id),
          issueCounts: this.domain.issueStatusCounts(project.id),
        }
      }
      case 'project.inspect': {
        // A probe of arbitrary host paths is management information; tokens
        // scoped to one project must not enumerate the filesystem.
        this.requireManager(context.actor, 'inspect project targets')
        return this.inspectProjectTarget({
          rootPath: text(input, 'rootPath'),
          kind: input.kind === 'git' || input.kind === 'files' ? input.kind : undefined,
          targetBranch: input.targetBranch === undefined ? undefined : text(input, 'targetBranch'),
        })
      }
      case 'project.create': {
        this.requireManager(context.actor, 'create projects')
        const idempotency = context.idempotencyKey ? this.idem(context, input) : undefined
        if (idempotency) {
          const existing = this.domain.getIdempotencyResult<Project>(actor, '', 'project.create', idempotency)
          if (existing !== undefined) return existing
        }
        return this.createProject(actor, input as unknown as CreateProjectInput, idempotency)
      }
      case 'project.update': {
        this.requireManager(context.actor, 'update projects')
        const projectId = text(input, 'projectId')
        const patch: Record<string, unknown> = {}
        for (const key of ['name', 'targetBranch', 'verificationCommand', 'kind'] as const) {
          if (key in input) patch[key] = input[key]
        }
        const current = this.domain.getProject(projectId)
        if ('rootPath' in input || 'targetBranch' in input) {
          const targetBranch = 'targetBranch' in input
            ? (input.targetBranch === null ? null : text(input, 'targetBranch'))
            : current.targetBranch
          const rootPath = await this.requireProjectTarget(
            { rootPath: 'rootPath' in input ? text(input, 'rootPath') : current.rootPath, kind: current.kind, targetBranch },
            projectId,
          )
          patch.rootPath = rootPath
          if ('targetBranch' in input) patch.targetBranch = targetBranch
        }
        const project = this.domain.updateProject(actor, projectId, patch as Parameters<typeof this.domain.updateProject>[2],
          number(input, 'expectedVersion'))
        this.supervisor.wake()
        return project
      }
      case 'project.archive': {
        this.requireManager(context.actor, 'archive projects')
        if (typeof input.archived !== 'boolean') throw new ApplicationError('invalid_input', 400, 'archived must be a boolean')
        const project = this.domain.setProjectArchived(actor, text(input, 'projectId'), input.archived, number(input, 'expectedVersion'))
        this.supervisor.wake()
        return project
      }
      case 'profile.list': return this.domain.listProfiles()
      case 'profile.capabilities': {
        this.requireManager(context.actor, 'inspect model capabilities')
        const harnessId = input.harnessId === undefined ? DEFAULT_HARNESS_ID : text(input, 'harnessId')
        const harness = getHarness(harnessId)
        if (!harness) throw new ApplicationError('invalid_input', 400, 'Unknown harness')
        const cli = harness.protocol !== 'dsh'
        if (input.configJson !== undefined && typeof input.configJson !== 'string') throw new ApplicationError('invalid_input', 400, 'configJson must be a JSON object string')
        let probeConfig: Record<string, unknown> = {}
        if (typeof input.configJson === 'string') {
          try {
            const value: unknown = JSON.parse(input.configJson)
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object required')
            probeConfig = value as Record<string, unknown>
          } catch { throw new ApplicationError('invalid_input', 400, 'configJson must be a JSON object string') }
        }
        if (cli && typeof input.modelId !== 'string') throw new ApplicationError('invalid_input', 400, 'modelId must be a string; use an empty string for the CLI default')
        // Discover effort options on the selected model independently of the saved effort.
        probeConfig.reasoningEffort = null
        probeConfig.modelId = cli ? input.modelId : text(input, 'modelId')
        const resolved = resolveProfileConfig({ harnessId,
          providerRef: cli ? harness.agent : text(input, 'providerRef'),
          modelId: cli && input.modelId === '' ? '' : text(input, 'modelId'),
          configJson: JSON.stringify(probeConfig),
        }, null)
        return this.supervisor.probeProfileCapabilities(resolved.providerRef, resolved.modelId,
          harnessId, JSON.parse(resolved.configJson) as Record<string, unknown>)
      }
      case 'profile.get': return this.domain.getProfile(text(input, 'profileId'))
      case 'profile.detail': {
        const profileId = text(input, 'profileId')
        return {
          profile: this.domain.getProfile(profileId),
          revisions: this.domain.listProfileRevisions(profileId),
          history: this.domain.listProfileHistory(profileId),
          activeRunCount: this.domain.profileActiveRunCount(profileId),
          lastCheck: this.supervisor.profileCheck(profileId) ?? null,
        }
      }
      case 'profile.check': {
        this.requireManager(context.actor, 'check profiles')
        const profile = this.domain.getProfile(text(input, 'profileId'))
        const resolved = resolveProfileConfig({ harnessId: profile.harnessId, configJson: profile.configJson }, null)
        const report = await this.supervisor.probeExecutor({
          harnessId: resolved.harnessId,
          providerRef: resolved.providerRef,
          modelId: resolved.modelId,
          reasoningEffort: resolved.reasoningEffort,
          config: JSON.parse(resolved.configJson) as Record<string, unknown>,
          live: input.live === true,
        })
        const status = profile.disabled ? 'disabled' : this.profileCheckStatus(report, input.live === true)
        const verifiedLevel = this.probeVerifiedLevel(report)
        this.supervisor.recordProfileCheck(profile.id, {
          status, verifiedLevel, checkedAt: report.checkedAt,
          profileVersion: profile.version, profileRevision: profile.revision,
        })
        return { profileId: profile.id, profileVersion: profile.version, profileRevision: profile.revision, status, verifiedLevel, report }
      }
      case 'executor.list': {
        this.requireManager(context.actor, 'inspect executors')
        const harness = input.harnessId === undefined ? undefined : getHarness(text(input, 'harnessId'))
        if (input.harnessId !== undefined && !harness) throw new ApplicationError('invalid_input', 400, 'Unknown harness')
        const harnesses = harness ? [harness] : [...HARNESSES]
        const inspections = await this.supervisor.inspectExecutors(harnesses.map((item) => item.id))
        return {
          items: harnesses.map((item, index) => {
            const inspection = inspections[index]
            const program = inspection?.program ?? { status: 'skipped', path: null, argv: null, source: null, detail: 'executable inspection unavailable' }
            const launch = inspection?.launch ?? { status: 'skipped', version: null, exitCode: null, detail: 'executable inspection unavailable' }
            const nextSteps: string[] = []
            if (program.status === 'missing' || program.status === 'invalid') {
              nextSteps.push(`Install ${item.name} and log in, then re-run list_executors`)
            } else if (launch.status === 'failed') {
              nextSteps.push(`Repair the ${item.name} installation, then re-run list_executors`)
            }
            return {
              harnessId: item.id, name: item.name, agent: item.agent, protocol: item.protocol,
              defaultCommand: [...item.command], versionArgs: [...(item.versionArgs ?? ['--version'])],
              program, launch, checkedAt: inspection?.checkedAt ?? null, nextSteps,
            }
          }),
        }
      }
      case 'executor.probe': {
        this.requireManager(context.actor, 'probe executors')
        const harness = getHarness(text(input, 'harnessId'))
        if (!harness) throw new ApplicationError('invalid_input', 400, 'Unknown harness')
        const probeConfig: Record<string, unknown> = {}
        if (input.command !== undefined) {
          if (!Array.isArray(input.command) || !input.command.length || input.command.some((part) => typeof part !== 'string' || !part)) {
            throw new ApplicationError('invalid_input', 400, 'command must be a nonempty argv array')
          }
          probeConfig.command = input.command
        }
        const resolved = resolveProfileConfig({
          harnessId: harness.id,
          providerRef: typeof input.providerRef === 'string' ? input.providerRef : harness.agent,
          modelId: typeof input.modelId === 'string' ? input.modelId : '',
          reasoningEffort: typeof input.reasoningEffort === 'string' && input.reasoningEffort !== '' ? input.reasoningEffort : null,
          configJson: JSON.stringify(probeConfig),
        }, null)
        return this.supervisor.probeExecutor({
          harnessId: resolved.harnessId,
          providerRef: resolved.providerRef,
          modelId: resolved.modelId,
          reasoningEffort: resolved.reasoningEffort,
          config: JSON.parse(resolved.configJson) as Record<string, unknown>,
          live: input.live === true,
        })
      }
      case 'profile.create': {
        this.requireManager(context.actor, 'create profiles')
        return this.domain.createProfile(actor, input as unknown as CreateProfileInput,
          context.idempotencyKey ? this.idem(context, input) : undefined)
      }
      case 'profile.copy': {
        this.requireManager(context.actor, 'copy profiles')
        const idempotency = context.idempotencyKey ? this.idem(context, input) : undefined
        if (idempotency) {
          const existing = this.domain.getIdempotencyResult<Profile>(actor, '', 'profile.copy', idempotency)
          if (existing !== undefined) return existing
        }
        return this.domain.copyProfile(actor, text(input, 'profileId'), text(input, 'name'), idempotency)
      }
      case 'profile.update': {
        this.requireManager(context.actor, 'edit profiles')
        const profileId = text(input, 'profileId')
        const expected: { version?: number; revision?: number } = {}
        if (input.expectedVersion !== undefined) expected.version = number(input, 'expectedVersion')
        if (input.expectedRevision !== undefined) expected.revision = number(input, 'expectedRevision')
        const { profileId: _id, expectedVersion: _v, expectedRevision: _r, ...changes } = input
        return this.domain.updateProfile(actor, profileId, changes as Partial<CreateProfileInput> & { disabled?: boolean }, expected)
      }
      case 'profile.history': return this.domain.listProfileHistory(text(input, 'profileId'))
      case 'issue.list': {
        const projectId = typeof input.projectId === 'string' ? input.projectId : undefined
        const status = typeof input.status === 'string' ? input.status : undefined
        const cursor = typeof input.cursor === 'string' ? input.cursor : undefined
        const parsedLimit = typeof input.limit === 'string' ? Number(input.limit) : input.limit
        const limit = typeof parsedLimit === 'number' && Number.isInteger(parsedLimit) ? parsedLimit : undefined
        if (projectId) this.guardProject(context.actor, projectId)
        if (!projectId && context.actor.projectIds !== null) {
          const groups = context.actor.projectIds.map((id) => this.domain.listIssues({ projectId: id,
            ...(status ? { status: status as any } : {}) }).items)
          return { items: groups.flat(), nextCursor: null }
        }
        return this.domain.listIssues({ ...(projectId ? { projectId } : {}), ...(status ? { status: status as any } : {}),
          ...(cursor ? { cursor } : {}), ...(limit !== undefined ? { limit } : {}) })
      }
      case 'issue.search': {
        const projectId = text(input, 'projectId')
        this.guardProject(context.actor, projectId)
        return searchIssueSummaries(this.domain, projectId, input)
      }
      case 'issue.context': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        return readIssueContext(this.domain, issueId, input)
      }
      case 'issue.create': {
        const projectId = text(input, 'projectId')
        this.guardProject(context.actor, projectId)
        const idempotency = this.idem(context, input)
        const existing = this.domain.getIdempotencyResult<Issue>(actor, projectId, 'issue.create', idempotency)
        if (existing !== undefined) return existing
        const assets = await this.resolveIssueAssets(input)
        await this.assertDeliverableOwnedPaths(projectId, input.ownedPaths)
        const issue = this.domain.createIssue(actor,
          { ...(input as unknown as CreateIssueInput), ...assets }, idempotency)
        this.supervisor.wake()
        return issue
      }
      case 'issue.get': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        return this.domain.getIssueDetail(issueId)
      }
      case 'issue.work': {
        const projectId = typeof input.projectId === 'string' ? input.projectId : undefined
        if (projectId) this.guardProject(context.actor, projectId)
        const projectIds = projectId ? [projectId] : context.actor.projectIds
        const page = this.domain.listWorkIssues({
          projectIds,
          open: input.scope !== 'all',
          cursor: typeof input.cursor === 'string' ? input.cursor : null,
          limit: typeof input.limit === 'number' ? input.limit : 20,
        })
        const snapshot = this.domain.getSchedulerSnapshot()
        return {
          items: page.items.map((issue) => this.workItem(issue)),
          nextCursor: page.nextCursor,
          counts: this.domain.workIssueCounts(projectIds),
          scheduler: {
            activeRunCount: snapshot.activeRunCount,
            globalMaxActive: snapshot.settings.globalMaxActive,
            settingsVersion: snapshot.settings.version,
          },
          generatedAt: new Date().toISOString(),
        }
      }
      case 'issue.plan': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        await this.assertDeliverableOwnedPaths(this.domain.getIssue(issueId).projectId, input.ownedPaths)
        const issue = this.domain.updateIssuePlan(actor, issueId, input as unknown as UpdateIssuePlanInput)
        this.supervisor.wake()
        return issue
      }
      case 'issue.checkpoints': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        return this.domain.listCheckpoints(issueId)
      }
      case 'issue.resume': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        const issue = this.domain.resumeCheckpoint(actor, issueId, text(input, 'checkpointId'), number(input, 'expectedIssueVersion'))
        this.supervisor.wake()
        return issue
      }
      case 'issue.comment': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        return this.domain.addIssueComment(actor, issueId, text(input, 'text'),
          context.idempotencyKey ? this.idem(context, input) : undefined)
      }
      case 'issue.cancel': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        return this.supervisor.cancel(issueId, number(input, 'expectedIssueVersion'), actor.id)
      }
      case 'issue.retry': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        const issue = this.domain.retryIssue(actor, issueId, number(input, 'expectedIssueVersion'))
        this.supervisor.wake()
        return issue
      }
      case 'issue.accept': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        return this.domain.acceptIssue(actor, issueId, text(input, 'deliveryId'), number(input, 'expectedIssueVersion'))
      }
      case 'issue.rework': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        const issue = this.domain.reworkIssue(actor, issueId, text(input, 'deliveryId'), text(input, 'instructions'), number(input, 'expectedIssueVersion'))
        this.supervisor.wake()
        return issue
      }
      case 'issue.markApplied': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        const issue = this.domain.getIssue(issueId)
        const project = this.domain.getProject(issue.projectId)
        const revision = await this.resolveAppliedRevision(project, input.revision)
        const result = this.domain.markApplied(actor, issueId, revision, number(input, 'expectedIssueVersion'))
        this.supervisor.wake()
        return result
      }
      case 'issue.evaluate': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        const body = {
          runId: text(input, 'runId'),
          deliveryId: typeof input.deliveryId === 'string' ? input.deliveryId : null,
          score: number(input, 'score'),
          comment: typeof input.comment === 'string' ? input.comment : '',
          expectedIssueVersion: number(input, 'expectedIssueVersion'),
        }
        return this.domain.evaluateIssue(actor, issueId, body, this.idem(context, input))
      }
      case 'run.get': {
        const runId = text(input, 'runId')
        this.guardRun(context.actor, runId)
        return this.domain.getRun(runId)
      }
      case 'run.checkpoint': {
        const runId = text(input, 'runId')
        this.guardRun(context.actor, runId)
        return this.supervisor.createCheckpoint(runId)
      }
      case 'run.events': {
        const runId = text(input, 'runId')
        this.guardRun(context.actor, runId)
        return this.domain.listEvents({ runId, after: typeof input.after === 'string' ? input.after : null,
          ...(typeof input.limit === 'number' ? { limit: input.limit } : {}) })
      }
      case 'run.message': {
        const runId = text(input, 'runId')
        this.guardRun(context.actor, runId)
        return this.domain.addRunMessage(actor, runId, text(input, 'text'))
      }
      case 'question.answer': {
        const runId = text(input, 'runId')
        this.guardRun(context.actor, runId)
        if (!input.answers || typeof input.answers !== 'object' || Array.isArray(input.answers)) {
          throw new ApplicationError('invalid_input', 400, 'answers must be an object')
        }
        return this.supervisor.answerQuestion(runId, text(input, 'questionId'), input.answers as Record<string, string>,
          actor.id, context.actor.kind === 'browser' ? 'operator' : 'agent')
      }
      case 'events.list': {
        const projectId = typeof input.projectId === 'string' ? input.projectId : undefined
        if (projectId) this.guardProject(context.actor, projectId)
        if (!projectId && context.actor.projectIds !== null) {
          throw new ApplicationError('project_required', 400, 'Specify a project for event access')
        }
        return this.domain.listEvents({ ...(projectId ? { projectId } : {}), after: typeof input.after === 'string' ? input.after : null })
      }
      default: throw new ApplicationError('unknown_operation', 404, `Unknown operation: ${operation}`)
    }
  }
}
