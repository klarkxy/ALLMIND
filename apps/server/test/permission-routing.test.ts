import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Issue, Profile, Project } from '@allmind/contracts'
import type { DshAcpExecutor, PermissionAnswer, RunEvent, RunHandle, RunSpec } from '@allmind/plugin-runtime-dsh'
import { AgentTools, type AgentStatus } from '../src/agent.ts'
import { AllmindApplication } from '../src/application.ts'

const browser = { kind: 'browser' as const, id: 'test-operator', projectIds: null, permissions: null }
const agent = { kind: 'agent' as const, id: 'local-agent', projectIds: null, permissions: null }

const OPTIONS = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
]

/** Emits one scripted permission event, then gates send on its answer. */
class PermissionWorker implements DshAcpExecutor {
  readonly answers: Array<{ requestId: string; answer: PermissionAnswer }> = []
  constructor(private readonly event: (cwd: string) => Partial<Extract<RunEvent, { type: 'permission' }>>) {}
  executionPolicySupport() { return { supported: true, diagnostic: null } }
  async checkReadiness() { return { ready: true, code: null, diagnostic: null } }
  async start(spec: RunSpec): Promise<RunHandle> {
    const answers = this.answers
    const fields = this.event(spec.cwd)
    let release: (() => void) | null = null
    const gate = new Promise<void>((done) => { release = done })
    return {
      runId: 'controlled', sessionId: 'session', state: 'ready', deliveryStatus: 'none', processFacts: undefined,
      route: undefined,
      events: (async function* () {
        yield { type: 'permission' as const, requestId: 'perm-1', sessionId: 'session',
          toolCallId: 'tool-1', options: OPTIONS, ...fields }
      })(),
      async send() { await gate; await writeFile(join(spec.cwd, 'result.txt'), 'done\n'); return { stopReason: 'end_turn' as const, promptEnded: true as const } },
      async answerPermission(requestId: string, answer: PermissionAnswer) { answers.push({ requestId, answer }); release?.() },
      async cancel() {}, async close() {},
      done: Promise.resolve({ state: 'closed', deliveryStatus: 'pending_acceptance',
        stopReason: 'end_turn', exitCode: 0, signal: null, rangeExited: true }),
    }
  }
  async closeAll() {}
}

async function setup(runtime: DshAcpExecutor) {
  const root = await mkdtemp(join(tmpdir(), 'allmind-perm-routing-'))
  const target = join(root, 'target')
  await mkdir(target)
  const app = await AllmindApplication.open(join(root, 'data'), runtime)
  const tools = new AgentTools(app)
  const invoke = (operation: string, input: Record<string, unknown>, key: string | null = null) =>
    app.invoke(operation, input, { actor: browser, idempotencyKey: key })
  const project = await invoke('project.create', { name: 'Policy', kind: 'files', rootPath: target }) as Project
  const profile = await invoke('profile.create', { name: 'Builder', avatarPresetId: 'default',
    providerRef: 'fake', modelId: 'fake-model', reasoningEffort: null }) as Profile
  const dispatch = async (attendance?: 'manual' | 'bounded-unattended') => await invoke('issue.create', {
    projectId: project.id, title: 'Policy work', description: 'Ask permission then write',
    acceptanceCriteria: [], dispatch: { mode: 'require', profileId: profile.id }, requesterRef: 'test',
    ...(attendance ? { attendance } : {}) }, crypto.randomUUID()) as Issue
  const waitFor = async (predicate: () => boolean, what: string, timeoutMs = 8_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
  }
  const close = async () => { await app.close(); await rm(root, { recursive: true, force: true }) }
  return { app, tools, invoke, project, profile, dispatch, waitFor, target, root, close }
}

test('an edit inside the workspace is answered allow_once without a question', { timeout: 20_000 }, async () => {
  const worker = new PermissionWorker((cwd) => ({ toolKind: 'edit', title: 'write out.txt', locations: [join(cwd, 'out.txt')] }))
  const s = await setup(worker)
  try {
    s.app.start()
    const issue = await s.dispatch()
    const detail = await (async () => {
      await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
      return s.app.domain.getIssueDetail(issue.id)
    })()
    assert.deepEqual(worker.answers, [{ requestId: 'perm-1', answer: { optionId: 'allow' } }])
    assert.equal(detail.questions.length, 0, 'policy-decided requests must not become questions')
    const events = s.app.domain.listEvents({ runId: detail.runs[0]!.id }).items
    const decision = events.find((event) => event.type === 'run.permission_decision')
    assert.ok(decision, 'a run.permission_decision event must be recorded')
    assert.equal((decision!.data as { decision: string }).decision, 'allow')
  } finally { await s.close() }
})

test('a fetch request is rejected once without a question', { timeout: 20_000 }, async () => {
  const worker = new PermissionWorker(() => ({ toolKind: 'fetch', title: 'fetch https://example.com' }))
  const s = await setup(worker)
  try {
    s.app.start()
    const issue = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    assert.deepEqual(worker.answers, [{ requestId: 'perm-1', answer: { optionId: 'deny' } }])
    const detail = s.app.domain.getIssueDetail(issue.id)
    const decision = s.app.domain.listEvents({ runId: detail.runs[0]!.id }).items
      .find((event) => event.type === 'run.permission_decision')
    assert.equal((decision!.data as { decision: string }).decision, 'deny')
  } finally { await s.close() }
})

test('an undecidable kind escalates to a question the agent sees in check', { timeout: 20_000 }, async () => {
  const worker = new PermissionWorker(() => ({ toolKind: 'other', title: 'opaque tool action' }))
  const s = await setup(worker)
  try {
    s.app.start()
    const issue = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssueDetail(issue.id).questions.length > 0, 'a pending question')
    const status = await s.tools.call('check', { issueId: issue.id }, agent) as AgentStatus
    assert.equal(status.needsInput, true)
    assert.equal(status.done, false)
    assert.equal(status.pendingQuestions.length, 1)
    assert.match(status.pendingQuestions[0]!.items[0]!.text, /允许执行（other，opaque tool action）/)
    const context = status.pendingQuestions[0]!.items[0]!.context
    assert.equal(context?.type, 'permission')
    assert.equal(context?.pathStatus, 'not_applicable')
    assert.equal(context?.toolKind, 'other')
    assert.ok(context!.expiresAt > context!.createdAt)
    await s.tools.call('answer', { issueId: issue.id, questionId: status.pendingQuestions[0]!.questionId,
      answers: { optionId: 'allow' } }, agent)
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    assert.deepEqual(worker.answers, [{ requestId: 'perm-1', answer: { optionId: 'allow' } }])
  } finally { await s.close() }
})

test('an unanswered escalated permission expires as an allmind-timeout rejection', { timeout: 20_000 }, async () => {
  const worker = new PermissionWorker(() => ({ toolKind: 'other', title: 'opaque tool action' }))
  const prior = process.env.ALLMIND_PERMISSION_TIMEOUT_MS
  process.env.ALLMIND_PERMISSION_TIMEOUT_MS = '200'
  const s = await setup(worker)
  try {
    s.app.start()
    const issue = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review', 15_000)
    assert.deepEqual(worker.answers, [{ requestId: 'perm-1', answer: { optionId: 'deny' } }])
    const detail = s.app.domain.getIssueDetail(issue.id)
    const events = s.app.domain.listEvents({ runId: detail.runs[0]!.id }).items
    const decision = events.find((event) => event.type === 'run.permission_decision'
      && (event.data as { decision?: string }).decision === 'timeout')
    assert.ok(decision, 'a timeout decision event must be recorded')
    assert.ok(events.some((event) => event.type === 'question.asked'), 'the question was asked')
    assert.ok(events.some((event) => event.type === 'question.answered'), 'the timeout answered the question')
  } finally {
    if (prior === undefined) delete process.env.ALLMIND_PERMISSION_TIMEOUT_MS
    else process.env.ALLMIND_PERMISSION_TIMEOUT_MS = prior
    await s.close()
  }
})
