import { dirname, isAbsolute, relative } from 'node:path'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type {
  CreateIssueInput,
  CreateProfileInput,
  CreateProjectInput,
  Id,
  Issue,
  SchedulerSettings,
  UpdateIssuePlanInput,
  StoragePolicy,
  Project,
} from '@lachesis/contracts'
import { resolveProfileConfig, type DomainIssueInput, type DomainService, type IdempotencyRef, type IssueAttachmentBytes } from '@lachesis/plugin-domain'
import { DEFAULT_HARNESS_ID, getHarness } from '@lachesis/contracts'
import LachesisDomain from '@lachesis/plugin-domain/plugin'
import { RangeExitUnconfirmedError, type DshAcpExecutor } from '@lachesis/plugin-runtime-dsh'
import LachesisHarnessDsh from '@lachesis/plugin-runtime-dsh/plugin'
import { ApplicationError, RunSupervisor } from '@lachesis/plugin-scheduler'
import LachesisScheduler from '@lachesis/plugin-scheduler/plugin'
import LachesisWorkspace from '@lachesis/plugin-workspace/plugin'
import type { Actor as AuthActor } from './auth.js'

export { ApplicationError }

export interface OperationContext {
  actor: AuthActor
  idempotencyKey: string | null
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

/** Equal to or a descendant of `root`, after platform case-normalization. */
function pathInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(pathKey(root), pathKey(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel))
}

const REFERENCE_LIMIT = 20
const ATTACHMENT_LIMIT = 50
const ATTACHMENT_MAX_BYTES = 1_048_576
const ATTACHMENT_TOTAL_MAX_BYTES = 8_388_608

/** Attachment names become relative paths under the run's .lachesis-refs/ directory. */
function attachmentName(value: unknown): string {
  const fail = (why: string): never => {
    throw new ApplicationError('invalid_attachment', 400, `Attachment name "${typeof value === 'string' ? value : String(value)}" ${why}`)
  }
  if (typeof value !== 'string') return fail('must be a string')
  const name = value.replaceAll('\\', '/')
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

export class LachesisApplication implements OperationInvoker {
  readonly domain: DomainService
  readonly supervisor: RunSupervisor
  private registrationQueue: Promise<unknown> = Promise.resolve()
  private readonly operations = new Set<Promise<unknown>>()
  private stopping = false
  private operationRangeUnconfirmed = false
  private closing: Promise<void> | null = null

  /**
   * Compose the plugin stack privately and open the application on it. This is
   * the path embedders take — the tests and the data-root lease contender — and
   * it builds the same services the HTTP service consumes from the launch
   * profile, so both paths exercise one wiring.
   */
  static async open(dataRoot: string, runtime?: DshAcpExecutor): Promise<LachesisApplication> {
    const ctx = new Context()
    try {
      // The harness loads first so an embedder can substitute a controlled
      // executor before the scheduler resolves one.
      await ctx.plugin(LachesisHarnessDsh, {})
      if (runtime) {
        const harness = ctx.get('lachesis.harness.dsh')
        if (!harness) throw new Error('lachesis.harness.dsh is unavailable')
        harness.override(runtime)
      }
      await ctx.plugin(LachesisDomain, { dataRoot })
      await ctx.plugin(LachesisWorkspace, { dataRoot })
      await ctx.plugin(LachesisScheduler, { dataRoot })
    } catch (error) {
      await ctx.fiber.dispose().catch(() => {})
      throw error
    }
    const lease = ctx.get('lachesis.dataRoot')
    const domain = ctx.get('lachesis.domain')
    const supervisor = ctx.get('lachesis.scheduler')
    if (!lease) throw new Error('lachesis.dataRoot is unavailable')
    if (!domain) throw new Error('lachesis.domain is unavailable')
    if (!supervisor) throw new Error('lachesis.scheduler is unavailable')
    return new LachesisApplication({
      domain,
      supervisor,
      dataRoot: lease.dataRoot,
      retain: () => lease.retain(),
      release: () => ctx.fiber.dispose(),
    })
  }

  /** Bind an application to services a surrounding context already provides. */
  static fromServices(services: ApplicationServices): LachesisApplication {
    return new LachesisApplication(services)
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
      // Preparation, application and verification may outlive an HTTP client.
      // Keep both the database and the process lease until accepted work settles.
      await Promise.allSettled([...this.operations])
      // Keep the process-lifetime lease if range shutdown failed. Releasing it
      // would let a second service recover the database while an old Job may live.
      if (this.operationRangeUnconfirmed) {
        this.services.retain()
        throw new RangeExitUnconfirmedError('Verification process exit is unconfirmed; the data lease is retained')
      }
      if (failure) {
        this.services.retain()
        throw failure
      }
      await this.services.release()
    })()
    await this.closing
  }

  private perform<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(new ApplicationError('service_stopping', 503, 'Lachesis is stopping'))
    const operation = Promise.resolve().then(work)
    this.operations.add(operation)
    void operation.finally(() => this.operations.delete(operation)).catch(() => {})
    return operation
  }

  private async serialProject<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    return this.supervisor.workspace.withTargetLock(this.domain.getProject(projectId).rootPath, work)
  }

  private targetNeedsRecovery(projectId: string, excludingId: string): boolean {
    // Evaluate after acquiring the target lock: another candidate may have failed
    // after this request passed its initial domain transition.
    let cursor: string | null = null
    do {
      const page = this.domain.listIssues({ projectId, limit: 100, ...(cursor ? { cursor } : {}) })
      for (const issue of page.items) {
        if (this.domain.listApplications(issue.id).some((item) => item.id !== excludingId && item.status === 'recovery_required')) return true
      }
      cursor = page.nextCursor
    } while (cursor)
    return false
  }

  private async createProject(actor: { kind: 'operator'; id: string }, input: CreateProjectInput) {
    const create = async () => {
      if (typeof input.rootPath !== 'string' || !isAbsolute(input.rootPath)) throw new ApplicationError('invalid_path', 400, 'Project path must be absolute')
      const rootPath = await realpath(input.rootPath)
      if (!(await stat(rootPath)).isDirectory()) throw new ApplicationError('invalid_path', 400, 'Project path must be a directory')
      const dataPath = await realpath(this.dataRoot)
      if (pathInsideRoot(dataPath, rootPath) || pathInsideRoot(rootPath, dataPath)) {
        throw new ApplicationError('invalid_path', 400, 'Project and service data directories must not overlap')
      }
      for (const project of this.domain.listProjects().items) {
        const existing = await realpath(project.rootPath)
        if (pathInsideRoot(existing, rootPath) || pathInsideRoot(rootPath, existing)) {
          throw new ApplicationError('target_overlap', 409, 'This target overlaps a registered project; use that project')
        }
      }
      return this.domain.createProject(actor, { ...input, rootPath })
    }
    const pending = this.registrationQueue.catch(() => {}).then(create)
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

  private guardPermission(actor: AuthActor, operation: string): void {
    if (actor.kind !== 'token') return
    const map: Record<string, string> = {
      'project.list': 'project.read', 'project.get': 'project.read', 'project.create': 'project.create',
      'profile.list': 'profile.read', 'profile.get': 'profile.read', 'profile.history': 'profile.read',
      'profile.create': 'profile.create', 'profile.update': 'profile.update',
      'issue.list': 'issue.read', 'issue.get': 'issue.read', 'issue.create': 'issue.create',
      'issue.comment': 'issue.comment', 'issue.cancel': 'issue.cancel', 'issue.retry': 'issue.retry',
      'issue.accept': 'issue.accept', 'issue.rework': 'issue.rework', 'issue.evaluate': 'issue.evaluate',
      'run.get': 'run.read', 'run.events': 'run.read', 'run.message': 'run.message',
      'question.answer': 'question.answer', 'application.prepare': 'application.prepare',
      'application.get': 'application.read', 'application.apply': 'application.apply',
      'events.list': 'events.read',
      'scheduler.get': 'scheduler.read', 'scheduler.update': 'scheduler.write',
      'project.dispatch': 'project.read', 'project.pause': 'project.control', 'project.readiness': 'project.control',
      'issue.plan': 'issue.create', 'issue.checkpoints': 'issue.read', 'issue.resume': 'issue.retry',
      'run.checkpoint': 'issue.rework', 'application.verification': 'application.read',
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

  private guardApplication(actor: AuthActor, id: Id): void {
    this.guardProject(actor, this.domain.getApplication(id).projectId)
  }

  readDeliveryFile(actor: AuthActor, deliveryId: Id, path: string) {
    return this.perform(async () => {
      const delivery = this.domain.getDelivery(deliveryId)
      this.guardIssue(actor, delivery.issueId)
      return this.supervisor.workspace.readDeliveryFile(deliveryId, path)
    })
  }

  readCheckpointFile(actor: AuthActor, checkpointId: Id, path: string) {
    return this.perform(async () => {
      const checkpoint = this.domain.getCheckpoint(checkpointId)
      this.guardIssue(actor, checkpoint.issueId)
      return this.supervisor.workspace.readDeliveryFile(checkpoint.id, path)
    })
  }

  private async withStorageOperation<T>(project: Project, action: () => Promise<T>): Promise<T> {
    const id = `operation-${crypto.randomUUID()}`
    const estimate = await this.supervisor.workspace.estimateRunReservation({ kind: project.kind,
      projectRoot: project.rootPath, targetBranch: project.targetBranch })
    this.domain.reserveStorageOperation(id, { ...estimate, observation: await this.supervisor.workspace.ledger.observe(),
      policyDigest: this.domain.storagePolicyDigest() })
    let confirmed = true
    try {
      const result = await action()
      if (result && typeof result === 'object' && 'status' in result && result.status === 'recovery_required') confirmed = false
      return result
    } catch (error) {
      if (error instanceof RangeExitUnconfirmedError || (error && typeof error === 'object' && 'code' in error && error.code === 'recovery_required')) confirmed = false
      throw error
    } finally {
      if (confirmed) {
        this.domain.confirmStorageOperationExit(id)
        this.domain.storageReservationBackend().release(id)
      }
    }
  }

  reviewDeliveryFile(actor: AuthActor, deliveryId: Id, path: string): Promise<import('@lachesis/plugin-workspace').DeliveryFileReview> {
    return this.perform(async () => {
      const delivery = this.domain.getDelivery(deliveryId)
      this.guardIssue(actor, delivery.issueId)
      return this.supervisor.workspace.reviewDeliveryFile(deliveryId, path)
    })
  }

  private idem(context: OperationContext, body: unknown): IdempotencyRef {
    if (!context.idempotencyKey) {
      throw new ApplicationError('idempotency_key_required', 400, 'Idempotency-Key is required')
    }
    return { key: context.idempotencyKey, body }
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
        if (context.actor.kind !== 'browser') throw new ApplicationError('permission_denied', 403, 'Only the local operator can change service capacity')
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
      case 'project.create': {
        if (context.actor.kind !== 'browser') throw new ApplicationError('permission_denied', 403, 'Only the local operator can create projects')
        return this.createProject(actor, input as unknown as CreateProjectInput)
      }
      case 'profile.list': return this.domain.listProfiles()
      case 'profile.capabilities': {
        if (context.actor.kind !== 'browser') throw new ApplicationError('permission_denied', 403, 'Only the local operator can inspect model capabilities')
        if (input.boundaryMode !== undefined && (typeof input.boundaryMode !== 'string' || !['whole-range', 'native-tools', 'trusted-host'].includes(input.boundaryMode))) {
          throw new ApplicationError('invalid_input', 400, 'Invalid execution boundary')
        }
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
          cli ? 'trusted-host' : input.boundaryMode === 'native-tools' ? 'native-tools' : 'whole-range', harnessId, JSON.parse(resolved.configJson) as Record<string, unknown>)
      }
      case 'profile.get': return this.domain.getProfile(text(input, 'profileId'))
      case 'profile.create': {
        if (context.actor.kind !== 'browser') throw new ApplicationError('permission_denied', 403, 'Only the local operator can create profiles')
        return this.domain.createProfile(actor, input as unknown as CreateProfileInput)
      }
      case 'profile.update': {
        if (context.actor.kind !== 'browser') throw new ApplicationError('permission_denied', 403, 'Only the local operator can edit profiles')
        const profileId = text(input, 'profileId')
        const expectedRevision = number(input, 'expectedRevision')
        const { profileId: _id, expectedRevision: _version, ...changes } = input
        return this.domain.updateProfile(actor, profileId, changes as Partial<CreateProfileInput> & { disabled?: boolean }, expectedRevision)
      }
      case 'profile.history': return this.domain.listProfileHistory(text(input, 'profileId'))
      case 'issue.list': {
        const withApplicationStatus = (items: Issue[]) => items.map((issue) => ({
          ...issue,
          applicationStatus: issue.acceptedDeliveryId
            ? this.domain.latestDeliveryApplication(issue.id, issue.acceptedDeliveryId)?.status ?? null
            : null,
        }))
        const projectId = typeof input.projectId === 'string' ? input.projectId : undefined
        const status = typeof input.status === 'string' ? input.status : undefined
        const cursor = typeof input.cursor === 'string' ? input.cursor : undefined
        const parsedLimit = typeof input.limit === 'string' ? Number(input.limit) : input.limit
        const limit = typeof parsedLimit === 'number' && Number.isInteger(parsedLimit) ? parsedLimit : undefined
        if (projectId) this.guardProject(context.actor, projectId)
        if (!projectId && context.actor.projectIds !== null) {
          const groups = context.actor.projectIds.map((id) => this.domain.listIssues({ projectId: id,
            ...(status ? { status: status as any } : {}) }).items)
          return { items: withApplicationStatus(groups.flat()), nextCursor: null }
        }
        const page = this.domain.listIssues({ ...(projectId ? { projectId } : {}), ...(status ? { status: status as any } : {}),
          ...(cursor ? { cursor } : {}), ...(limit !== undefined ? { limit } : {}) })
        return { ...page, items: withApplicationStatus(page.items) }
      }
      case 'issue.create': {
        const projectId = text(input, 'projectId')
        this.guardProject(context.actor, projectId)
        const assets = await this.resolveIssueAssets(input)
        const issue = this.domain.createIssue(actor,
          { ...(input as unknown as CreateIssueInput), ...assets }, this.idem(context, input))
        this.supervisor.wake()
        return issue
      }
      case 'issue.get': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        return this.domain.getIssueDetail(issueId)
      }
      case 'issue.plan': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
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
        return this.domain.addIssueComment(actor, issueId, text(input, 'text'))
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
        const deliveryId = text(input, 'deliveryId')
        const latestFailure = this.domain.listApplications(issueId).filter((item) => item.deliveryId === deliveryId &&
          ['failed', 'conflict'].includes(item.status)).at(-1)
        const report = latestFailure ? await this.supervisor.workspace.readVerification(latestFailure.id) : null
        const instructions = [text(input, 'instructions'), latestFailure ?
          `Integration failure (${latestFailure.id}):\n${report?.summary ?? latestFailure.diagnostic ?? latestFailure.status}` : '',
          report ? `Verification command: ${JSON.stringify(report.command)}\nExit: ${report.exitCode ?? report.signal ?? 'unknown'}; output truncated: ${report.truncated}` : '',
        ].filter(Boolean).join('\n\n')
        const issue = this.domain.reworkIssue(actor, issueId, deliveryId, instructions, number(input, 'expectedIssueVersion'))
        this.supervisor.wake()
        return issue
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
        return this.supervisor.answerQuestion(runId, text(input, 'questionId'), input.answers as Record<string, string>, actor.id)
      }
      case 'application.prepare': {
        const issueId = text(input, 'issueId')
        this.guardIssue(context.actor, issueId)
        const issue = this.domain.getIssue(issueId)
        const receipt = this.domain.getIdempotencyResult<{ id: string }>(actor, issue.projectId,
          'issue.integrate', this.idem(context, input))
        if (receipt) {
          const current = this.domain.getApplication(receipt.id)
          if (current.status !== 'queued') return current
        }
        if (issue.status !== 'accepted') throw new ApplicationError('not_accepted', 409, 'Accept the delivery before preparing an application')
        return this.withStorageOperation(this.domain.getProject(issue.projectId), async () => {
        const application = this.domain.createIntegration(actor, issueId, text(input, 'deliveryId'), number(input, 'expectedIssueVersion'), this.idem(context, input))
        return this.serialProject(application.projectId, async () => {
          const current = this.domain.getApplication(application.id)
          if (current.status !== 'queued') return current
          if (this.targetNeedsRecovery(current.projectId, current.id)) {
            return this.domain.reportApplicationOutcome(actor, current.id, { status: 'failed', diagnostic: 'Project target requires recovery before further integration' })
          }
          const project = this.domain.getProject(current.projectId)
          this.domain.reportApplicationOutcome(actor, current.id, { status: 'integrating' })
          try {
            const outcome = await this.supervisor.workspace.integrate({
              applicationId: current.id,
              deliveryId: current.deliveryId,
              projectRoot: project.rootPath,
              targetBranch: project.targetBranch,
              verificationCommand: project.verificationCommand,
            })
            return this.domain.reportApplicationOutcome(actor, current.id, outcome)
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'recovery_required') this.operationRangeUnconfirmed = true
            return this.domain.reportApplicationOutcome(actor, current.id, {
              status: error instanceof Error && 'code' in error && error.code === 'recovery_required' ? 'recovery_required' : 'failed',
              diagnostic: error instanceof Error ? error.message : String(error),
            })
          }
        })
        })
      }
      case 'application.get': {
        const id = text(input, 'applicationId')
        this.guardApplication(context.actor, id)
        return this.domain.getApplicationDetail(id)
      }
      case 'application.verification': {
        const id = text(input, 'applicationId')
        this.guardApplication(context.actor, id)
        return this.supervisor.workspace.readVerification(id)
      }
      case 'application.apply': {
        const id = text(input, 'applicationId')
        this.guardApplication(context.actor, id)
        const expectedTarget = input.expectedTarget === null ? null : text(input, 'expectedTarget')
        const before = this.domain.getApplication(id)
        const receipt = this.domain.getIdempotencyResult<{ id: string }>(actor, before.projectId,
          'application.apply', this.idem(context, input))
        if (receipt && before.status !== 'applying') return before
        if (before.status === 'applied') {
          this.domain.applyApplication(actor, id, expectedTarget, this.idem(context, input))
          return this.domain.getApplication(id)
        }
        return this.withStorageOperation(this.domain.getProject(before.projectId), async () => {
        const application = this.domain.applyApplication(actor, id, expectedTarget, this.idem(context, input))
        return this.serialProject(application.projectId, async () => {
          const current = this.domain.getApplication(id)
          if (current.status !== 'applying') return current
          if (this.targetNeedsRecovery(current.projectId, current.id)) {
            return this.domain.reportApplicationOutcome(actor, current.id, { status: 'failed', diagnostic: 'Project target requires recovery before further application' })
          }
          const project = this.domain.getProject(current.projectId)
          try {
            const outcome = await this.supervisor.workspace.apply({
              applicationId: current.id,
              expectedTarget,
              verificationCommand: project.verificationCommand,
            })
            return this.domain.reportApplicationOutcome(actor, current.id, outcome)
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'recovery_required') this.operationRangeUnconfirmed = true
            return this.domain.reportApplicationOutcome(actor, current.id, {
              status: 'recovery_required', diagnostic: error instanceof Error ? error.message : String(error),
            })
          }
        })
        })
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
