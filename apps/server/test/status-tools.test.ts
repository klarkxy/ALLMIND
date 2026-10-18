import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import type { Issue, PermissionContext, Profile, Project, RunSummary } from '@allmind/contracts'
import type { DshAcpExecutor, ExecutableInspection, PermissionAnswer, RunEvent, RunHandle, RunSpec } from '@allmind/plugin-runtime-dsh'
import { AgentTools, type AgentStatus } from '../src/agent.ts'
import { AllmindApplication } from '../src/application.ts'

const browser = { kind: 'browser' as const, id: 'test-operator', projectIds: null, permissions: null }
const agent = { kind: 'agent' as const, id: 'local-agent', projectIds: null, permissions: null }
const code = (error: unknown) => (error as { code?: string }).code
const httpStatus = (error: unknown) => (error as { status?: number }).status

const OPTIONS = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
]

test('approval context and recorded history redact secrets before JSON persistence', { timeout: 30_000 }, async () => {
  const secret = 'review-only-"quoted"\\secret-20261014'
  const envName = 'ALLMIND_TEST_APPROVAL_SECRET'
  const previous = process.env[envName]
  process.env[envName] = secret
  const s = await setup({
    gateSend: true,
    events: [{ type: 'permission', requestId: 'secret-permission', sessionId: 'sess-1', toolCallId: 'secret-tool',
      options: OPTIONS, toolKind: 'edit', title: `Write ${secret}`,
      rawInput: { path: 'other/b.txt', content: `payload ${secret}; serialized ${JSON.stringify({ secret })}` } }],
    write: [{ path: 'src/result.txt', content: 'done' }],
  })
  const assertRedacted = (value: unknown): void => {
    if (typeof value === 'string') {
      assert.ok(!value.includes(secret))
      assert.ok(!value.includes(JSON.stringify(secret).slice(1, -1)))
    } else if (value && typeof value === 'object') {
      for (const item of Object.values(value)) assertRedacted(item)
    }
  }
  try {
    s.app.start()
    const issue = await s.dispatch({ ownedPaths: ['src/'] })
    await s.waitFor(() => s.app.domain.listPendingQuestions(issue.id).length > 0, 'secret approval')
    const checked = await s.tools.call('check', { issueId: issue.id }, agent) as AgentStatus
    const waited = await s.tools.call('wait', { issueId: issue.id, timeoutSec: 0 }, agent) as AgentStatus
    assertRedacted(checked)
    assertRedacted(waited)
    assertRedacted(s.app.domain.listPendingQuestions(issue.id))
    assert.equal(checked.pendingQuestions[0]!.items[0]!.context!.writeSummary!.preview,
      'payload [redacted]; serialized {"secret":"[redacted]"}')
    await s.tools.call('answer', { issueId: issue.id, questionId: checked.pendingQuestions[0]!.questionId,
      answers: { optionId: 'deny' } }, agent)
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'redacted review')
    assertRedacted(await s.tools.call('get_issue', { issueId: issue.id, section: 'history' }, agent))
    assertRedacted(await s.tools.call('get_transcript', { issueId: issue.id }, agent))
  } finally {
    await s.close()
    if (previous === undefined) delete process.env[envName]
    else process.env[envName] = previous
  }
})

interface Script {
  inspect?: ExecutableInspection | Error
  events?: RunEvent[]
  write?: Array<{ path: string; content: string | Uint8Array }>
  delete?: string[]
  fail?: string
  /** Permission events gate send() until an answer arrives. */
  gateSend?: boolean
}

class ScriptedCli implements DshAcpExecutor {
  readonly inspections: string[] = []
  readonly answers: Array<{ requestId: string; answer: PermissionAnswer }> = []
  constructor(private readonly script: Script) {}
  executionPolicySupport() { return { supported: true, diagnostic: null } }
  async checkReadiness() { return { ready: true, code: null, diagnostic: null } }
  async inspectExecutable(harnessId: string): Promise<ExecutableInspection> {
    this.inspections.push(harnessId)
    if (this.script.inspect instanceof Error) throw this.script.inspect
    if (this.script.inspect) return this.script.inspect
    return {
      harnessId,
      program: { status: 'found', path: `/fake/${harnessId}`, argv: [harnessId], source: 'default', detail: null },
      launch: { status: 'passed', version: '9.9.9', exitCode: 0, detail: null },
      checkedAt: new Date().toISOString(),
    }
  }
  async start(spec: RunSpec): Promise<RunHandle> {
    const script = this.script
    const answers = this.answers
    let release: (() => void) | null = null
    const gate = new Promise<void>((done) => { release = done })
    return {
      runId: 'controlled', sessionId: 'sess-1', state: 'ready', deliveryStatus: 'none',
      processFacts: undefined, route: undefined,
      events: (async function* () { for (const event of script.events ?? []) yield event })(),
      async send() {
        if (script.gateSend) await gate
        if (script.fail) throw new Error(script.fail)
        for (const file of script.write ?? []) {
          const target = join(spec.cwd, file.path)
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, file.content)
        }
        for (const path of script.delete ?? []) await rm(join(spec.cwd, path), { force: true })
        return { stopReason: 'end_turn' as const, promptEnded: true as const }
      },
      async answerPermission(requestId: string, answer: PermissionAnswer) {
        answers.push({ requestId, answer })
        release?.()
      },
      async cancel() {}, async close() {},
      done: Promise.resolve({ state: 'closed', deliveryStatus: 'pending_acceptance',
        stopReason: 'end_turn', exitCode: 0, signal: null, rangeExited: true }),
    }
  }
  async closeAll() {}
}

async function setup(script: Script) {
  const root = await mkdtemp(join(tmpdir(), 'allmind-status-'))
  const target = join(root, 'target')
  await mkdir(target)
  const cli = new ScriptedCli(script)
  const app = await AllmindApplication.open(join(root, 'data'), cli)
  const tools = new AgentTools(app)
  const invoke = (operation: string, input: Record<string, unknown>, key: string | null = null) =>
    app.invoke(operation, input, { actor: browser, idempotencyKey: key })
  const project = await invoke('project.create', { name: 'P', kind: 'files', rootPath: target }) as Project
  const profile = await invoke('profile.create', { name: 'Worker', avatarPresetId: 'default',
    harnessId: 'minimax-acp', modelId: '' }) as Profile
  const dispatch = async (extra: Record<string, unknown> = {}) => await invoke('issue.create', {
    projectId: project.id, title: 'Work', description: 'Do work', acceptanceCriteria: [],
    dispatch: { mode: 'require', profileId: profile.id }, requesterRef: 'test', ...extra,
  }, crypto.randomUUID()) as Issue
  const waitFor = async (predicate: () => boolean, what: string, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
  }
  const close = async () => {
    await app.close()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Refusing to remove a non-temporary directory')
    await rm(root, { recursive: true, force: true })
  }
  return { app, tools, cli, invoke, project, profile, dispatch, waitFor, target, root, close }
}

test('an escalated permission carries the full context through check and answer records source agent', { timeout: 30_000 }, async () => {
  const s = await setup({
    gateSend: true,
    events: [{ type: 'permission', requestId: 'perm-1', sessionId: 'sess-1', toolCallId: 'tool-1',
      options: OPTIONS, toolKind: 'edit', title: 'Write',
      rawInput: { path: 'other/b.txt', content: 'payload' } }],
    write: [{ path: 'out.txt', content: 'done' }],
  })
  try {
    s.app.start()
    const issue = await s.dispatch({ ownedPaths: ['src/'] })
    await s.waitFor(() => s.app.domain.getIssueDetail(issue.id).questions.length > 0, 'a pending question')
    const status = await s.tools.call('check', { issueId: issue.id }, agent) as AgentStatus
    const context = status.pendingQuestions[0]!.items[0]!.context as PermissionContext
    assert.equal(context.type, 'permission')
    assert.equal(context.issueId, issue.id)
    assert.equal(context.toolKind, 'edit')
    assert.equal(context.toolKindSource, 'client')
    assert.equal(context.toolName, 'Write')
    assert.equal(context.requestId, 'perm-1')
    assert.equal(context.toolCallId, 'tool-1')
    assert.equal(context.pathStatus, 'resolved')
    assert.equal(context.paths.length, 1)
    assert.equal(context.paths[0]!.source, 'rawInput.path')
    assert.equal(context.paths[0]!.relative, 'other/b.txt')
    assert.equal(context.paths[0]!.scope, 'outside_owned')
    assert.deepEqual(context.ticketScope.ownedPaths, ['src/'])
    assert.equal(context.options.length, 2)
    assert.equal(context.rule.decision, 'escalate')
    assert.match(context.rule.reason, /outside the ticket owned paths/)
    assert.ok(Date.parse(context.expiresAt) > Date.parse(context.createdAt))
    assert.equal(context.writeSummary?.preview, 'payload')
    assert.match(status.pendingQuestions[0]!.items[0]!.text, /other\/b\.txt/)

    await s.tools.call('answer', { issueId: issue.id, questionId: status.pendingQuestions[0]!.questionId,
      answers: { optionId: 'allow' } }, agent)
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    const detail = s.app.domain.getIssueDetail(issue.id)
    const decisions = s.app.domain.listEvents({ runId: detail.runs[0]!.id }).items
      .filter((event) => event.type === 'run.permission_decision')
    const answered = decisions.find((event) => (event.data as { decision?: string }).decision === 'allow')
    assert.equal((answered!.data as { source?: string }).source, 'agent')
    assert.equal((answered!.data as { pathSource?: string }).pathSource, 'rawInput')
    assert.equal((answered!.data as { kindSource?: string }).kindSource, 'client')
    assert.deepEqual((answered!.data as { paths?: string[] }).paths, ['other/b.txt'])
    const escalated = decisions.find((event) => (event.data as { decision?: string }).decision === 'escalate')
    assert.equal((escalated!.data as { source?: string }).source, 'rule')

    // A question id that outlives its run cannot be answered again.
    const error = await s.app.invoke('question.answer',
      { runId: detail.runs[0]!.id, questionId: status.pendingQuestions[0]!.questionId, answers: { optionId: 'deny' } },
      { actor: browser, idempotencyKey: null }).then(() => null, (failure: unknown) => failure)
    assert.equal(code(error), 'run_not_live')
  } finally { await s.close() }
})

test('a rule allow records source rule and a kimi-style rawInput path needs no question', { timeout: 30_000 }, async () => {
  const s = await setup({
    gateSend: true,
    events: [{ type: 'permission', requestId: 'perm-1', sessionId: 'sess-1', toolCallId: 'tool-1',
      options: OPTIONS, title: 'Write', rawInput: { path: 'out/result.json', content: '{}' } }],
    write: [{ path: 'out/result.json', content: '{}' }],
  })
  try {
    s.app.start()
    const issue = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    assert.deepEqual(s.cli.answers, [{ requestId: 'perm-1', answer: { optionId: 'allow' } }])
    const detail = s.app.domain.getIssueDetail(issue.id)
    assert.equal(detail.questions.length, 0)
    const decision = s.app.domain.listEvents({ runId: detail.runs[0]!.id }).items
      .find((event) => event.type === 'run.permission_decision')!
    assert.equal((decision.data as { decision?: string }).decision, 'allow')
    assert.equal((decision.data as { source?: string }).source, 'rule')
    // kind was inferred from path+content evidence, not sent by the client.
    assert.equal((decision.data as { kindSource?: string }).kindSource, 'inferred')
    assert.equal((decision.data as { kind?: string }).kind, 'edit')
  } finally { await s.close() }
})

test('kimi-style streamed argument JSON auto-allows an owned write and records content pathSource', { timeout: 30_000 }, async () => {
  // The runtime merges the cumulative tool_call_update content into
  // argumentsFromContent before the permission event reaches the supervisor.
  const s = await setup({
    gateSend: true,
    events: [{ type: 'permission', requestId: 'perm-1', sessionId: 'sess-1',
      toolCallId: '0:tool_kimi', options: OPTIONS, toolKind: 'edit', title: 'Write',
      argumentsFromContent: { path: 'deliverable/scope-ok.txt', content: 'ok' } }],
    write: [{ path: 'deliverable/scope-ok.txt', content: 'ok' }],
  })
  try {
    s.app.start()
    const issue = await s.dispatch({ ownedPaths: ['deliverable/'] })
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    assert.deepEqual(s.cli.answers, [{ requestId: 'perm-1', answer: { optionId: 'allow' } }])
    const detail = s.app.domain.getIssueDetail(issue.id)
    assert.equal(detail.questions.length, 0)
    const decision = detail.runs.flatMap((run) => s.app.domain.listEvents({ runId: run.id }).items)
      .find((event) => event.type === 'run.permission_decision')!
    assert.equal((decision.data as { decision?: string }).decision, 'allow')
    assert.equal((decision.data as { source?: string }).source, 'rule')
    assert.equal((decision.data as { pathSource?: string }).pathSource, 'content')
    assert.deepEqual((decision.data as { paths?: string[] }).paths, ['deliverable/scope-ok.txt'])
  } finally { await s.close() }
})

test('a content-derived path outside the ticket owned paths escalates with outside_owned scope', { timeout: 30_000 }, async () => {
  const s = await setup({
    gateSend: true,
    events: [{ type: 'permission', requestId: 'perm-1', sessionId: 'sess-1',
      toolCallId: '0:tool_kimi', options: OPTIONS, toolKind: 'edit', title: 'Write',
      argumentsFromContent: { path: 'outside/forbidden.txt', content: 'x' } }],
    write: [{ path: 'out.txt', content: 'done' }],
  })
  try {
    s.app.start()
    const issue = await s.dispatch({ ownedPaths: ['src/'] })
    await s.waitFor(() => s.app.domain.getIssueDetail(issue.id).questions.length > 0, 'a pending question')
    const status = await s.tools.call('check', { issueId: issue.id }, agent) as AgentStatus
    const context = status.pendingQuestions[0]!.items[0]!.context as PermissionContext
    assert.equal(context.paths[0]!.source, 'content.path')
    assert.equal(context.paths[0]!.relative, 'outside/forbidden.txt')
    assert.equal(context.paths[0]!.scope, 'outside_owned')
    assert.equal(context.rule.decision, 'escalate')
    const detail = s.app.domain.getIssueDetail(issue.id)
    const escalated = detail.runs.flatMap((run) => s.app.domain.listEvents({ runId: run.id }).items)
      .find((event) => event.type === 'run.permission_decision')!
    assert.equal((escalated.data as { source?: string }).source, 'rule')
    assert.equal((escalated.data as { pathSource?: string }).pathSource, 'content')
    await s.tools.call('answer', { issueId: issue.id, questionId: status.pendingQuestions[0]!.questionId,
      answers: { optionId: 'deny' } }, agent)
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
  } finally { await s.close() }
})

test('run.executor records the inspected version and a failed inspection never fails the run', { timeout: 30_000 }, async () => {
  const s = await setup({ write: [{ path: 'out.txt', content: 'x' }] })
  try {
    s.app.start()
    const issue = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    assert.deepEqual(s.cli.inspections, ['minimax-acp'])
    const run = s.app.domain.getIssueDetail(issue.id).runs[0]!
    const event = s.app.domain.listEvents({ runId: run.id }).items
      .find((item) => item.type === 'run.executor')!
    assert.deepEqual(event.data, { harnessId: 'minimax-acp', path: '/fake/minimax-acp',
      version: '9.9.9', versionSource: 'inspected', checkedAt: (event.data as { checkedAt: string }).checkedAt })
    const status = await s.tools.call('check', { issueId: issue.id }, agent) as AgentStatus
    assert.equal(status.run!.executable!.path, '/fake/minimax-acp')
    assert.equal(status.run!.executable!.version, '9.9.9')
    assert.equal(status.run!.executable!.versionSource, 'inspected')
  } finally { await s.close() }

  const failing = await setup({ inspect: new Error('version check blew up'), write: [{ path: 'out.txt', content: 'x' }] })
  try {
    failing.app.start()
    const issue = await failing.dispatch()
    await failing.waitFor(() => failing.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    const run = failing.app.domain.getIssueDetail(issue.id).runs[0]!
    const event = failing.app.domain.listEvents({ runId: run.id }).items
      .find((item) => item.type === 'run.executor')!
    assert.equal((event.data as { version: string | null }).version, null)
    assert.match((event.data as { detail?: string }).detail ?? '', /blew up/)
  } finally { await failing.close() }
})

test('a failing run classifies into AgentStatus.failure with nextActions', { timeout: 30_000 }, async () => {
  const s = await setup({ fail: 'authentication required: please log in' })
  try {
    s.app.start()
    const issue = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'failed', 'failed')
    const status = await s.tools.call('check', { issueId: issue.id }, agent) as AgentStatus
    assert.equal(status.failure!.category, 'auth_required')
    assert.equal(status.failure!.retryable, false)
    assert.match(status.failure!.diagnostic ?? '', /authentication required/)
    assert.deepEqual(status.nextActions, ['check_profile', 'update_profile', 'rework', 'cancel'])
  } finally { await s.close() }
})

test('status lists open work with blockers, counts, cursor and the reported route', { timeout: 60_000 }, async () => {
  const s = await setup({
    events: [{ type: 'route', route: { provider: 'p', model: 'm',
      modelOptionValue: 'm:minimax:MiniMax-M2:u', configOptions: [] } }],
    write: [{ path: 'out.txt', content: 'x' }],
  })
  try {
    s.app.start()
    const accepted = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssue(accepted.id).status === 'awaiting_review', 'review 1')
    const delivery1 = s.app.domain.getIssueDetail(accepted.id).deliveries[0]!
    await s.invoke('issue.accept', { issueId: accepted.id, deliveryId: delivery1.id,
      expectedIssueVersion: s.app.domain.getIssue(accepted.id).version })
    const applied = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssue(applied.id).status === 'awaiting_review', 'review 2')
    const delivery2 = s.app.domain.getIssueDetail(applied.id).deliveries[0]!
    const appliedIssue = await s.invoke('issue.accept',
      { issueId: applied.id, deliveryId: delivery2.id,
        expectedIssueVersion: s.app.domain.getIssue(applied.id).version }) as Issue
    await s.invoke('issue.markApplied', { issueId: applied.id, expectedIssueVersion: appliedIssue.version })

    // Paused dispatch keeps the next two issues queued; cancel one of them.
    const dispatch = s.app.domain.getProjectDispatchState(s.project.id)
    await s.invoke('project.pause', { projectId: s.project.id, paused: true, expectedVersion: dispatch.version })
    const cancelled = await s.dispatch()
    const queued = await s.dispatch()
    await s.invoke('issue.cancel', { issueId: cancelled.id, expectedIssueVersion: s.app.domain.getIssue(cancelled.id).version })

    const page = await s.tools.call('status', {}, agent) as {
      items: Array<{ issueId: string; status: string; blocker: { reason: string } | null;
        nextActions: string[]; run: RunSummary | null; latestDelivery: { fileCount: number } | null }>
      nextCursor: string | null; counts: Record<string, number>
      scheduler: { activeRunCount: number; globalMaxActive: number; settingsVersion: number }
      generatedAt: string
    }
    const ids = page.items.map((item) => item.issueId)
    assert.ok(ids.includes(queued.id), 'queued issues are open')
    assert.ok(ids.includes(accepted.id), 'accepted-but-unapplied with files stays open')
    assert.ok(!ids.includes(applied.id), 'an applied accepted issue is closed')
    assert.ok(!ids.includes(cancelled.id), 'cancelled issues are never open')
    const queuedRow = page.items.find((item) => item.issueId === queued.id)!
    assert.equal(queuedRow.blocker!.reason, 'paused')
    assert.deepEqual(queuedRow.nextActions, ['wait', 'set_project_dispatch'])
    const acceptedRow = page.items.find((item) => item.issueId === accepted.id)!
    assert.deepEqual(acceptedRow.nextActions, ['mark_applied'])
    assert.equal(acceptedRow.latestDelivery!.fileCount, 1)
    assert.equal(acceptedRow.run!.requested.modelId, '')
    assert.equal(acceptedRow.run!.actual!.modelId, 'minimax/MiniMax-M2')
    assert.equal(acceptedRow.run!.actual!.wireValue, 'm:minimax:MiniMax-M2:u')
    assert.equal(acceptedRow.run!.actual!.source, 'client_route')
    assert.equal(acceptedRow.run!.usage, null)
    assert.equal(page.counts['cancelled'], 1)
    assert.equal(page.counts['accepted'], 2)
    assert.equal(page.counts['queued'], 1)

    const all = await s.tools.call('status', { scope: 'all' }, agent) as { items: Array<{ issueId: string }> }
    assert.equal(all.items.length, 4)

    const first = await s.tools.call('status', { scope: 'all', limit: 2 }, agent) as
      { items: Array<{ issueId: string }>; nextCursor: string | null }
    assert.equal(first.items.length, 2)
    assert.ok(first.nextCursor)
    const second = await s.tools.call('status', { scope: 'all', limit: 2, cursor: first.nextCursor! }, agent) as
      { items: Array<{ issueId: string }>; nextCursor: string | null }
    assert.equal(second.items.length, 2)
    assert.equal(second.nextCursor, null)
    assert.deepEqual(new Set([...first.items, ...second.items].map((item) => item.issueId)).size, 4)

    const token = { kind: 'token' as const, id: 'tok', projectIds: [s.project.id], permissions: ['issue.read'] }
    const scoped = await s.tools.call('status', {}, token) as { items: Array<{ issueId: string }> }
    assert.equal(scoped.items.length, page.items.length)
    const denied = await s.tools.call('status', { projectId: 'other-project' }, token).then(() => null, (e: unknown) => e)
    assert.equal(code(denied), 'project_denied')
    const noPerm = await s.tools.call('status', {},
      { kind: 'token' as const, id: 'tok2', projectIds: [s.project.id], permissions: ['run.read'] }).then(() => null, (e: unknown) => e)
    assert.equal(code(noPerm), 'permission_denied')
  } finally { await s.close() }
})

test('get_delivery_file returns utf8, base64, deleted files and honors the size cap', { timeout: 30_000 }, async () => {
  const s = await setup({
    write: [
      { path: 'result.txt', content: 'hello delivery\n' },
      { path: 'blob.bin', content: new Uint8Array([0, 1, 2, 3, 255]) },
    ],
    delete: ['old.txt'],
  })
  const prior = process.env.ALLMIND_DELIVERY_FILE_MAX_BYTES
  try {
    await writeFile(join(s.target, 'old.txt'), 'the file that will be deleted')
    s.app.start()
    const issue = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')

    const utf8 = await s.tools.call('get_delivery_file', { issueId: issue.id, path: 'result.txt' }, agent) as
      { path: string; kind: string; encoding: string; content: string | null; sha256: string | null;
        baseline: { sha256: string; size: number } | null; baseRef: string | null }
    assert.equal(utf8.kind, 'added')
    assert.equal(utf8.encoding, 'utf8')
    assert.equal(utf8.content, 'hello delivery\n')
    assert.ok(/^[0-9a-f]{64}$/.test(utf8.sha256!))
    assert.equal(utf8.baseline, null, 'added files have no baseline')
    assert.match(utf8.baseRef ?? '', /^files:/)

    const binary = await s.tools.call('get_delivery_file', { issueId: issue.id, path: 'blob.bin' }, agent) as
      { encoding: string; content: string | null }
    assert.equal(binary.encoding, 'base64', 'binary bytes fall back to base64 even when utf8 was asked')
    assert.equal(Buffer.from(binary.content!, 'base64')[4], 255)
    const explicit = await s.tools.call('get_delivery_file', { issueId: issue.id, path: 'blob.bin', encoding: 'base64' }, agent) as
      { encoding: string }
    assert.equal(explicit.encoding, 'base64')

    const deleted = await s.tools.call('get_delivery_file', { issueId: issue.id, path: 'old.txt' }, agent) as
      { kind: string; content: string | null; baseline: { sha256: string; size: number } | null }
    assert.equal(deleted.kind, 'deleted')
    assert.equal(deleted.content, null)
    assert.equal(deleted.baseline!.size, 'the file that will be deleted'.length)

    process.env.ALLMIND_DELIVERY_FILE_MAX_BYTES = '4'
    const tooLarge = await s.tools.call('get_delivery_file', { issueId: issue.id, path: 'result.txt' }, agent)
      .then(() => null, (e: unknown) => e)
    assert.equal(code(tooLarge), 'file_too_large')
    assert.equal(httpStatus(tooLarge), 413)
    assert.match((tooLarge as { message?: string }).message ?? '', /GET \/api\/v1\/deliveries\//)
  } finally {
    if (prior === undefined) delete process.env.ALLMIND_DELIVERY_FILE_MAX_BYTES
    else process.env.ALLMIND_DELIVERY_FILE_MAX_BYTES = prior
    await s.close()
  }
})

test('full delivery reads preserve BOM bytes and force base64 for valid-UTF8 binary files', { timeout: 30_000 }, async () => {
  const files = [
    { path: 'bom.txt', content: new Uint8Array([0xef, 0xbb, 0xbf, 0x41, 0x0a]) },
    { path: 'controls.bin', content: new Uint8Array([0, 1, 2, 3]) },
    { path: 'empty.txt', content: new Uint8Array() },
  ]
  const s = await setup({ write: files })
  try {
    s.app.start()
    const issue = await s.dispatch()
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'byte-preserving review')
    for (const file of files) {
      for (const requested of ['utf8', 'base64'] as const) {
        const result = await s.tools.call('get_delivery_file', {
          issueId: issue.id, path: file.path, encoding: requested,
        }, agent) as { content: string; encoding: 'utf8' | 'base64'; sha256: string; size: number }
        const bytes = Buffer.from(result.content, result.encoding)
        assert.deepEqual(bytes, Buffer.from(file.content))
        assert.equal(bytes.byteLength, result.size)
        assert.equal(createHash('sha256').update(bytes).digest('hex'), result.sha256)
        if (file.path === 'controls.bin') assert.equal(result.encoding, 'base64')
        if (file.path === 'bom.txt' && requested === 'utf8') assert.equal(result.content.charCodeAt(0), 0xfeff)
      }
    }
  } finally { await s.close() }
})

test('ownedPaths under an excluded directory are rejected at create and plan time', { timeout: 30_000 }, async () => {
  const s = await setup({ write: [{ path: 'deliverable/x.json', content: '{}' }] })
  try {
    s.app.start()
    const rejected = await s.dispatch({ ownedPaths: ['out/x.json'] }).then(() => null, (e: unknown) => e)
    assert.equal(code(rejected), 'invalid_scope')
    assert.match((rejected as { message?: string }).message ?? '', /excluded directory \(out\)/)
    const nested = await s.dispatch({ ownedPaths: ['sub/build/y.json'] }).then(() => null, (e: unknown) => e)
    assert.equal(code(nested), 'invalid_scope')
    // readOnlyPaths are unaffected by the deliverability rule, and a file
    // literally named "out" (no directory segment) stays deliverable.
    const issue = await s.dispatch({ ownedPaths: ['deliverable/x.json', 'out'], readOnlyPaths: ['out/'] })
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')

    // Plan updates apply to unstarted issues; keep one queued behind a pause.
    const dispatchState = s.app.domain.getProjectDispatchState(s.project.id)
    await s.invoke('project.pause', { projectId: s.project.id, paused: true, expectedVersion: dispatchState.version })
    const queued = await s.dispatch()
    assert.equal(s.app.domain.getIssue(queued.id).status, 'queued')
    const badPlan = await s.invoke('issue.plan', { issueId: queued.id,
      expectedIssueVersion: s.app.domain.getIssue(queued.id).version,
      ownedPaths: ['coverage/z.json'] }).then(() => null, (e: unknown) => e)
    assert.equal(code(badPlan), 'invalid_scope')
    const planned = await s.invoke('issue.plan', { issueId: queued.id,
      expectedIssueVersion: s.app.domain.getIssue(queued.id).version,
      ownedPaths: ['deliverable/y.json'] })
    assert.equal((planned as Issue).id, queued.id)
    await s.invoke('issue.cancel', { issueId: queued.id, expectedIssueVersion: (planned as Issue).version })
  } finally { await s.close() }
})
