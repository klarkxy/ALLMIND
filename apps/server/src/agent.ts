import { realpath } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { AGENT_TOOLS } from '@allmind/contracts/agent-tools'
import type { Issue, PermissionContext, Profile, Project, RunSummary, SchedulerSnapshot } from '@allmind/contracts'
import type { IssueComment, IssueDetail } from '@allmind/plugin-domain'
import { ZodError } from 'zod'
import { ApplicationError, type AllmindApplication } from './application.js'
import type { Actor as AuthActor } from './auth.js'

const DONE: ReadonlySet<string> = new Set(['awaiting_review', 'accepted', 'failed', 'cancelled', 'recovery_required'])

export interface AgentStatus {
  issueId: string
  title: string
  status: Issue['status']
  version: number
  done: boolean
  needsInput: boolean
  timedOut: boolean
  currentRunId: string | null
  latestDelivery: { deliveryId: string; runId: string; summary: string; fileCount: number } | null
  applied: { at: string; revision: string | null } | null
  pendingQuestions: Array<{
    questionId: string
    runId: string
    items: Array<{
      id: string
      text: string
      options: string[] | undefined
      optionLabels: Record<string, string> | undefined
      /** Full permission detail for escalated approvals; no transcript lookup needed. */
      context: PermissionContext | undefined
    }>
  }>
  /** Dispatch decision reason for queued/blocked issues; null otherwise. */
  blocker: { reason: string; detail: string } | null
  /** Classified failure for failed/recovery_required issues; null otherwise. */
  failure: { category: string; retryable: boolean; nextAction: string; diagnostic: string | null } | null
  nextActions: string[]
  run: RunSummary | null
}

/**
 * The agent-facing tool surface. Every tool validates its input against the
 * shared AGENT_TOOLS table and composes the existing application operations, so
 * scope and permission guards and all domain logic stay in one place.
 */
export class AgentTools {
  constructor(private readonly app: AllmindApplication) {}

  private invoke(operation: string, input: Record<string, unknown>, actor: AuthActor, idempotencyKey: string | null = null, idempotencyBody?: unknown): Promise<unknown> {
    return this.app.invoke(operation, input, { actor, idempotencyKey, ...(idempotencyBody !== undefined ? { idempotencyBody } : {}) })
  }

  private async detail(actor: AuthActor, issueId: string): Promise<IssueDetail> {
    return await this.invoke('issue.get', { issueId }, actor) as IssueDetail
  }

  async call(name: string, rawInput: unknown, actor: AuthActor): Promise<unknown> {
    const tool = AGENT_TOOLS.find((candidate) => candidate.name === name)
    if (!tool) throw new ApplicationError('unknown_tool', 404, `Unknown agent tool: ${name}`)
    let input: Record<string, unknown>
    try {
      input = tool.input.parse(rawInput ?? {}) as Record<string, unknown>
    } catch (error) {
      if (error instanceof ZodError) {
        const summary = error.issues.slice(0, 3)
          .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')
        throw new ApplicationError('invalid_input', 400, `Invalid ${tool.name} input: ${summary}`)
      }
      throw error
    }
    switch (tool.name) {
      case 'list_projects': {
        const page = await this.invoke('project.list', {}, actor) as { items: Project[] }
        return { items: page.items.map(({ id, name, kind, rootPath, targetBranch, version, archivedAt }) =>
          ({ id, name, kind, rootPath, targetBranch, version, archivedAt })) }
      }
      case 'list_profiles': {
        const page = await this.invoke('profile.list', {}, actor) as { items: Array<Record<string, unknown>> }
        return { items: page.items.map(({ id, name, harnessId, providerRef, modelId, reasoningEffort, disabled, revision, version }) =>
          ({ id, name, harnessId, providerRef, modelId, reasoningEffort, disabled, revision, version,
            lastCheck: this.app.profileCheck(id as string) })) }
      }
      case 'dispatch': return this.dispatch(input, actor)
      case 'search_issues': return this.invoke('issue.search', input, actor)
      case 'get_issue': return this.invoke('issue.context', input, actor)
      case 'wait': return this.wait(actor, input.issueId as string, input.timeoutSec as number)
      case 'check': return this.wait(actor, input.issueId as string, 0)
      case 'get_result': return this.getResult(input, actor)
      case 'get_transcript': return this.getTranscript(input, actor)
      case 'answer': return this.answer(input, actor)
      case 'send': {
        const comment = await this.invoke('issue.comment', { issueId: input.issueId, text: input.text }, actor, input.requestId as string) as IssueComment
        return { commentId: comment.id }
      }
      case 'rework': return this.rework(input, actor)
      case 'accept': return this.accept(input, actor)
      case 'mark_applied': return this.markApplied(input, actor)
      case 'evaluate': return this.evaluate(input, actor)
      case 'cancel': {
        const issue = (await this.detail(actor, input.issueId as string)).issue
        return this.invoke('issue.cancel',
          { issueId: issue.id, expectedIssueVersion: input.expectedVersion ?? issue.version }, actor)
      }
      case 'get_project': return this.invoke('project.detail', { projectId: input.projectId }, actor)
      case 'inspect_project_target': return this.invoke('project.inspect', input, actor)
      case 'create_project': {
        const { requestId, ...body } = input
        return this.invoke('project.create', body, actor, requestId as string, input)
      }
      case 'update_project': return this.invoke('project.update', input, actor)
      case 'set_project_dispatch': return this.invoke('project.pause', input, actor)
      case 'archive_project': return this.invoke('project.archive', input, actor)
      case 'check_project_environment': return this.checkEnvironment(input, actor)
      case 'get_profile': return this.invoke('profile.detail', { profileId: input.profileId }, actor)
      case 'create_profile': return this.createProfile(input, actor)
      case 'update_profile': return this.updateProfile(input, actor)
      case 'copy_profile': {
        const { requestId, ...body } = input
        return this.invoke('profile.copy', body, actor, requestId as string, input)
      }
      case 'list_executors': return this.invoke('executor.list', input, actor)
      case 'probe_executor': return this.invoke('executor.probe', input, actor)
      case 'check_profile': return this.invoke('profile.check', input, actor)
      case 'get_scheduler': return this.invoke('scheduler.get', input, actor)
      case 'update_scheduler': return this.updateScheduler(input, actor)
      case 'status': return this.invoke('issue.work', input, actor)
      case 'get_delivery_file': return this.getDeliveryFile(input, actor)
    }
  }

  private async getDeliveryFile(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const detail = await this.detail(actor, input.issueId as string)
    return this.app.deliveryFile(actor, detail.issue.id,
      (input.deliveryId as string | undefined) ?? null, input.path as string,
      input.encoding === 'base64' ? 'base64' : 'utf8')
  }

  private async checkEnvironment(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const detail = await this.invoke('project.detail', { projectId: input.projectId }, actor) as { dispatch: { version: number } }
    return this.invoke('project.readiness', {
      projectId: input.projectId,
      expectedVersion: detail.dispatch.version,
      ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
    }, actor)
  }

  private async createProfile(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const config: Record<string, unknown> = {}
    if (input.command !== undefined) config.command = input.command
    if (input.maxAccessMode !== undefined) config.maxAccessMode = input.maxAccessMode
    if (input.maxAttendance !== undefined) config.maxAttendance = input.maxAttendance
    const body: Record<string, unknown> = {
      name: input.name,
      avatarPresetId: input.avatarPresetId,
      harnessId: input.harnessId,
      configJson: JSON.stringify(config),
    }
    for (const key of ['modelId', 'providerRef', 'reasoningEffort'] as const) {
      if (input[key] !== undefined) body[key] = input[key]
    }
    return this.invoke('profile.create', body, actor, input.requestId as string, input)
  }

  private async updateProfile(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const { profile } = await this.invoke('profile.detail', { profileId: input.profileId }, actor) as { profile: Profile }
    const config = JSON.parse(profile.configJson) as Record<string, unknown>
    for (const key of ['command', 'maxAccessMode', 'maxAttendance'] as const) {
      if (input[key] === undefined) continue
      if (input[key] === null) delete config[key]
      else config[key] = input[key]
    }
    const body: Record<string, unknown> = {
      profileId: profile.id,
      expectedVersion: input.expectedVersion,
      configJson: JSON.stringify(config),
    }
    for (const key of ['name', 'avatarPresetId', 'harnessId', 'providerRef', 'modelId', 'reasoningEffort', 'disabled'] as const) {
      if (input[key] !== undefined) body[key] = input[key]
    }
    return this.invoke('profile.update', body, actor)
  }

  private async updateScheduler(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    // The settings read needs a project scope tokens never legitimately hold
    // here; fail manager-gating first so denials report permission_denied.
    if (actor.kind !== 'browser' && actor.kind !== 'agent') {
      throw new ApplicationError('permission_denied', 403, 'Only the local operator or the local main agent can change service capacity')
    }
    const snapshot = await this.invoke('scheduler.get', {}, actor) as SchedulerSnapshot
    const profileLimits = { ...snapshot.settings.profileLimits }
    const providerLimits = { ...snapshot.settings.providerLimits }
    for (const [key, value] of Object.entries(input.profileLimits ?? {}) as Array<[string, number | null]>) {
      if (value === null) delete profileLimits[key]
      else profileLimits[key] = value
    }
    for (const [key, value] of Object.entries(input.providerLimits ?? {}) as Array<[string, number | null]>) {
      if (value === null) delete providerLimits[key]
      else providerLimits[key] = value
    }
    return this.invoke('scheduler.update', {
      expectedVersion: input.expectedVersion,
      globalMaxActive: input.globalMaxActive ?? snapshot.settings.globalMaxActive,
      profileLimits,
      providerLimits,
    }, actor)
  }

  private async dispatch(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const { items } = await this.invoke('project.list', {}, actor) as { items: Project[] }
    let project = items.find((candidate) => candidate.id === input.project)
    if (!project && typeof input.project === 'string' && isAbsolute(input.project)) {
      const target = await realpath(input.project).catch(() => null)
      if (target) {
        const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
        for (const candidate of items) {
          const root = await realpath(candidate.rootPath).catch(() => null)
          if (!root) continue
          const rel = relative(key(root), key(target))
          // Registered projects can never overlap, so at most one contains the path.
          if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
            project = candidate
            break
          }
        }
      }
    }
    if (!project) {
      throw new ApplicationError('project_not_found', 404, `No registered project matches '${String(input.project)}'`)
    }
    const profileId = typeof input.profileId === 'string' ? input.profileId : undefined
    const mode = (input.profileMode as 'require' | 'auto' | undefined) ?? (profileId ? 'require' : 'auto')
    if (mode === 'require' && !profileId) {
      throw new ApplicationError('invalid_input', 400, 'profileMode "require" needs a profileId')
    }
    const issue = await this.invoke('issue.create', {
      projectId: project.id,
      title: input.title,
      description: input.description,
      acceptanceCriteria: input.acceptanceCriteria,
      dispatch: { mode, profileId: mode === 'require' ? profileId : null },
      ...(input.dependsOn ? { dependsOn: input.dependsOn } : {}),
      ...(input.relatedIssues ? { relatedIssues: input.relatedIssues } : {}),
      ...(input.ownedPaths ? { ownedPaths: input.ownedPaths } : {}),
      ...(input.references ? { references: input.references } : {}),
      ...(input.attachments ? { attachments: input.attachments } : {}),
      requesterRef: actor.id,
      clientRequestId: input.requestId,
      attendance: input.attendance,
    }, actor, input.requestId as string) as Issue
    return { issueId: issue.id, status: issue.status, version: issue.version }
  }

  private snapshot(detail: IssueDetail): AgentStatus {
    const issue = detail.issue
    const latest = detail.deliveries.at(-1) ?? null
    const work = this.app.workItem(issue)
    return {
      issueId: issue.id,
      title: issue.title,
      status: issue.status,
      version: issue.version,
      done: DONE.has(issue.status),
      needsInput: detail.questions.length > 0 || issue.status === 'needs_input',
      timedOut: false,
      currentRunId: issue.currentRunId,
      latestDelivery: latest
        ? { deliveryId: latest.id, runId: latest.runId, summary: latest.summary, fileCount: latest.files.length }
        : null,
      applied: issue.applied,
      pendingQuestions: detail.questions.map((question) => ({
        questionId: question.id,
        runId: question.runId,
        items: question.questions.map((item) => ({
          id: item.id, text: item.text, options: item.options, optionLabels: item.optionLabels,
          context: item.context,
        })),
      })),
      blocker: work.blocker,
      failure: work.failure,
      nextActions: work.nextActions,
      run: work.run,
    }
  }

  /**
   * Polls issue.get — each poll is an ordinary tracked invoke, but the loop
   * itself is not, so a 600 s wait never delays service shutdown. When the app
   * is stopping the next poll rejects with service_stopping.
   */
  private async wait(actor: AuthActor, issueId: string, timeoutSec: number): Promise<AgentStatus> {
    const deadline = Date.now() + timeoutSec * 1000
    for (;;) {
      const status = this.snapshot(await this.detail(actor, issueId))
      if (status.done || status.needsInput) return status
      if (Date.now() >= deadline) return { ...status, timedOut: timeoutSec > 0 }
      await delay(500)
    }
  }

  private async getResult(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const detail = await this.detail(actor, input.issueId as string)
    const deliveryId = (input.deliveryId as string | undefined) ?? detail.deliveries.at(-1)?.id
    if (!deliveryId) throw new ApplicationError('no_delivery', 409, 'This issue has no delivery yet')
    const delivery = detail.deliveries.find((candidate) => candidate.id === deliveryId)
    if (!delivery) throw new ApplicationError('not_found', 404, 'Delivery does not belong to this issue')
    if (input.path !== undefined) {
      return this.app.reviewDeliveryFile(actor, delivery.id, input.path as string)
    }
    const run = detail.runs.find((candidate) => candidate.id === delivery.runId)
    return {
      deliveryId: delivery.id,
      runId: delivery.runId,
      profileId: delivery.profileId,
      summary: delivery.summary,
      finalResponse: delivery.finalResponse,
      files: delivery.files,
      evidence: delivery.evidence,
      baseRef: run?.baseRef ?? null,
      createdAt: delivery.createdAt,
    }
  }

  private async getTranscript(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const detail = await this.detail(actor, input.issueId as string)
    const runId = (input.runId as string | undefined) ?? detail.issue.currentRunId ?? detail.runs.at(-1)?.id
    if (!runId || !detail.runs.some((run) => run.id === runId)) {
      throw new ApplicationError('not_found', 404, 'No such run on this issue')
    }
    return this.invoke('run.events', {
      runId,
      ...(typeof input.after === 'string' ? { after: input.after } : {}),
      limit: input.limit,
    }, actor)
  }

  private async answer(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const detail = await this.detail(actor, input.issueId as string)
    const question = detail.questions.find((candidate) => candidate.id === input.questionId)
    if (!question) throw new ApplicationError('question_not_found', 404, 'No pending question with that id on this issue')
    return this.invoke('question.answer', {
      runId: question.runId, questionId: question.id, answers: input.answers,
    }, actor)
  }

  private async rework(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const detail = await this.detail(actor, input.issueId as string)
    const issue = detail.issue
    const expectedIssueVersion = input.expectedVersion ?? issue.version
    if (issue.status === 'failed') {
      await this.invoke('issue.comment', { issueId: issue.id, text: input.instructions }, actor)
      return this.invoke('issue.retry', { issueId: issue.id, expectedIssueVersion }, actor)
    }
    const delivery = issue.status === 'awaiting_review'
      ? [...detail.deliveries].reverse().find((candidate) => candidate.runId === issue.currentRunId)
      : issue.status === 'accepted'
        ? detail.deliveries.find((candidate) => candidate.id === issue.acceptedDeliveryId)
        : undefined
    if (!delivery) {
      if (issue.status === 'awaiting_review' || issue.status === 'accepted') {
        throw new ApplicationError('no_delivery', 409, 'This issue has no delivery to rework from')
      }
      throw new ApplicationError('not_reworkable', 409, `An issue with status '${issue.status}' cannot be reworked`)
    }
    return this.invoke('issue.rework', {
      issueId: issue.id, deliveryId: delivery.id, instructions: input.instructions, expectedIssueVersion,
    }, actor)
  }

  private async accept(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const detail = await this.detail(actor, input.issueId as string)
    const deliveryId = (input.deliveryId as string | undefined) ??
      [...detail.deliveries].reverse().find((candidate) => candidate.runId === detail.issue.currentRunId)?.id
    if (!deliveryId) throw new ApplicationError('no_delivery', 409, 'This issue has no delivery from the current run')
    const issue = await this.invoke('issue.accept', {
      issueId: detail.issue.id, deliveryId,
      expectedIssueVersion: input.expectedVersion ?? detail.issue.version,
    }, actor) as Issue
    // A supplied revision implies applied: the agent already landed the change.
    if (input.applied === true || typeof input.revision === 'string') {
      return this.invoke('issue.markApplied', {
        issueId: issue.id,
        ...(typeof input.revision === 'string' ? { revision: input.revision } : {}),
        expectedIssueVersion: issue.version,
      }, actor)
    }
    return issue
  }

  private async markApplied(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const detail = await this.detail(actor, input.issueId as string)
    return this.invoke('issue.markApplied', {
      issueId: detail.issue.id,
      ...(typeof input.revision === 'string' ? { revision: input.revision } : {}),
      expectedIssueVersion: input.expectedVersion ?? detail.issue.version,
    }, actor)
  }

  private async evaluate(input: Record<string, unknown>, actor: AuthActor): Promise<unknown> {
    const detail = await this.detail(actor, input.issueId as string)
    const issue = detail.issue
    const deliveryId = (input.deliveryId as string | undefined) ?? issue.acceptedDeliveryId ?? detail.deliveries.at(-1)?.id ?? null
    const runId = (input.runId as string | undefined) ??
      (deliveryId ? detail.deliveries.find((candidate) => candidate.id === deliveryId)?.runId : undefined) ??
      issue.currentRunId
    if (!runId) throw new ApplicationError('not_evaluatable', 409, 'This issue has no run to evaluate')
    return this.invoke('issue.evaluate', {
      issueId: issue.id,
      runId,
      ...(deliveryId ? { deliveryId } : {}),
      score: input.score,
      ...(typeof input.comment === 'string' ? { comment: input.comment } : {}),
      expectedIssueVersion: input.expectedVersion ?? issue.version,
    }, actor, input.requestId as string, input)
  }
}
