import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import type { Issue, Profile, Project } from '@allmind/contracts'
import type { DshAcpExecutor, RunHandle, RunSpec } from '@allmind/plugin-runtime-dsh'
import { AgentTools, type AgentStatus } from '../src/agent.ts'
import { AllmindApplication } from '../src/application.ts'

const browser = { kind: 'browser' as const, id: 'test-operator', projectIds: null, permissions: null }
const agent = { kind: 'agent' as const, id: 'local-agent', projectIds: null, permissions: null }

const code = (error: unknown) => (error as { code?: string }).code

/** Completes after writing result.txt, optionally gated behind a permission answer. */
class ControlledCli implements DshAcpExecutor {
  constructor(private readonly exitCode = 0, private readonly askPermission = false) {}
  executionPolicySupport() { return { supported: true, diagnostic: null } }
  async checkReadiness() { return { ready: true, code: null, diagnostic: null } }
  async start(spec: RunSpec): Promise<RunHandle> {
    const askPermission = this.askPermission
    const exitCode = this.exitCode
    let release: (() => void) | null = null
    const gate = new Promise<void>((done) => { release = done })
    return {
      runId: 'controlled', sessionId: 'session', state: 'ready', deliveryStatus: 'none', processFacts: undefined,
      route: undefined,
      events: (async function* () {
        if (askPermission) {
          yield { type: 'permission' as const, requestId: 'perm-1', sessionId: 'session', toolCallId: 'tool-1',
            title: 'write result.txt', options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ] }
        }
      })(),
      async send() {
        if (askPermission) await gate
        await writeFile(join(spec.cwd, 'result.txt'), 'CLI result\n')
        return { stopReason: 'end_turn' as const, promptEnded: true as const }
      },
      async answerPermission() { release?.() },
      async cancel() {}, async close() {},
      done: Promise.resolve({ state: 'closed', deliveryStatus: 'pending_acceptance',
        stopReason: 'end_turn', exitCode, signal: null, rangeExited: true }),
    }
  }
  async closeAll() {}
}

async function setup(runtime: DshAcpExecutor) {
  const root = await mkdtemp(join(tmpdir(), 'allmind-agent-tools-'))
  const target = join(root, 'target')
  await mkdir(target)
  const app = await AllmindApplication.open(join(root, 'data'), runtime)
  const tools = new AgentTools(app)
  const invoke = (operation: string, input: Record<string, unknown>, key: string | null = null) =>
    app.invoke(operation, input, { actor: browser, idempotencyKey: key })
  const project = await invoke('project.create', { name: 'Agent', kind: 'files', rootPath: target }) as Project
  const profile = await invoke('profile.create', { name: 'Builder', avatarPresetId: 'default',
    providerRef: 'fake', modelId: 'fake-model', reasoningEffort: null }) as Profile
  const close = async () => {
    await app.close()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Refusing to remove a non-temporary directory')
    await rm(root, { recursive: true, force: true })
  }
  return { app, tools, invoke, project, profile, target, root, close }
}

test('dispatch resolves a subdirectory path to its project and honors requestId idempotency', async () => {
  const s = await setup(new ControlledCli())
  try {
    const nested = join(s.target, 'docs', 'deep')
    await mkdir(nested, { recursive: true })
    const input = { requestId: 'req-1', project: nested, title: 'Task', description: 'Do work' }
    const first = await s.tools.call('dispatch', input, agent) as { issueId: string; status: string }
    assert.equal(first.status, 'queued')
    // The issue landed on the project that contains the path.
    assert.equal(s.app.domain.getIssue(first.issueId).projectId, s.project.id)
    const replay = await s.tools.call('dispatch', input, agent) as { issueId: string }
    assert.equal(replay.issueId, first.issueId)
    const conflict = await s.tools.call('dispatch', { ...input, title: 'Different' }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(conflict, 'idempotency_conflict')
    const missing = await s.tools.call('dispatch', { ...input, requestId: 'req-2', project: join(s.root, 'nowhere') }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(missing, 'project_not_found')
  } finally { await s.close() }
})

test('wait surfaces a pending permission, answer resumes, and the delivery can be reviewed, accepted and evaluated', { timeout: 30_000 }, async () => {
  const s = await setup(new ControlledCli(0, true))
  try {
    s.app.start()
    const dispatched = await s.tools.call('dispatch', {
      requestId: 'req-perm', project: s.project.id, title: 'Ask then write',
      description: 'Ask permission and write result.txt', profileId: s.profile.id,
    }, agent) as { issueId: string }
    const asked = await s.tools.call('wait', { issueId: dispatched.issueId, timeoutSec: 10 }, agent) as AgentStatus
    assert.equal(asked.needsInput, true)
    assert.equal(asked.done, false)
    assert.equal(asked.status, 'needs_input')
    const question = asked.pendingQuestions[0]!
    assert.equal(question.runId, asked.currentRunId)
    const item = question.items[0]!
    assert.deepEqual(item.options, ['allow', 'deny'])
    assert.equal(item.optionLabels?.allow, 'Allow')
    await s.tools.call('answer', { issueId: dispatched.issueId, questionId: question.questionId,
      answers: { optionId: 'allow' } }, agent)
    const finished = await s.tools.call('wait', { issueId: dispatched.issueId, timeoutSec: 10 }, agent) as AgentStatus
    assert.equal(finished.needsInput, false)
    assert.equal(finished.done, true)
    assert.equal(finished.status, 'awaiting_review')
    assert.equal(finished.latestDelivery?.fileCount, 1)
    const result = await s.tools.call('get_result', { issueId: dispatched.issueId }, agent) as {
      deliveryId: string; files: Array<{ path: string }>; finalResponse: string | null }
    assert.deepEqual(result.files.map((file) => file.path), ['result.txt'])
    const review = await s.tools.call('get_result', { issueId: dispatched.issueId, path: 'result.txt' }, agent) as {
      path: string; after: string | null }
    assert.equal(review.path, 'result.txt')
    assert.equal(review.after, 'CLI result\n')
    const accepted = await s.tools.call('accept', { issueId: dispatched.issueId }, agent) as Issue
    assert.equal(accepted.status, 'accepted')
    assert.equal(accepted.acceptedDeliveryId, result.deliveryId)
    await s.tools.call('evaluate', { requestId: 'eval-clean', issueId: dispatched.issueId, score: 5, comment: 'Clean' }, agent)
    const checked = await s.tools.call('check', { issueId: dispatched.issueId }, agent) as AgentStatus
    assert.equal(checked.status, 'accepted')
    assert.equal(checked.done, true)
  } finally { await s.close() }
})

test('wait on a paused project times out quickly instead of blocking', async () => {
  const s = await setup(new ControlledCli())
  try {
    const dispatch = await s.invoke('project.dispatch', { projectId: s.project.id }) as { version: number }
    await s.invoke('project.pause', { projectId: s.project.id, paused: true, expectedVersion: dispatch.version })
    s.app.start()
    const dispatched = await s.tools.call('dispatch', {
      requestId: 'req-paused', project: s.project.id, title: 'Queued', description: 'Never claimed',
    }, agent) as { issueId: string }
    const started = Date.now()
    const status = await s.tools.call('wait', { issueId: dispatched.issueId, timeoutSec: 1 }, agent) as AgentStatus
    assert.ok(Date.now() - started < 2_500)
    assert.equal(status.timedOut, true)
    assert.equal(status.done, false)
    assert.equal(status.needsInput, false)
  } finally { await s.close() }
})

test('send stores a comment and rework on a failed issue comments then retries', { timeout: 30_000 }, async () => {
  const s = await setup(new ControlledCli(7))
  try {
    s.app.start()
    const dispatched = await s.tools.call('dispatch', {
      requestId: 'req-fail', project: s.project.id, title: 'Failing work', description: 'Exit nonzero',
      profileId: s.profile.id,
    }, agent) as { issueId: string }
    const failed = await s.tools.call('wait', { issueId: dispatched.issueId, timeoutSec: 10 }, agent) as AgentStatus
    assert.equal(failed.status, 'failed')
    const sent = await s.tools.call('send', { requestId: 'send-noted', issueId: dispatched.issueId, text: 'Noted' }, agent) as { commentId: string }
    assert.ok(sent.commentId)
    const reworked = await s.tools.call('rework', { issueId: dispatched.issueId, instructions: 'Try again' }, agent) as Issue
    assert.ok(['queued', 'blocked'].includes(reworked.status))
    const detail = s.app.domain.getIssueDetail(dispatched.issueId)
    assert.deepEqual(detail.comments.map((comment) => comment.text), ['Noted', 'Try again'])
  } finally { await s.close() }
})

test('invalid input and unknown tools are reported as agent errors', async () => {
  const s = await setup(new ControlledCli())
  try {
    const invalid = await s.tools.call('wait', { issueId: 42 }, agent).then(() => null, (error: unknown) => code(error))
    assert.equal(invalid, 'invalid_input')
    const unknown = await s.tools.call('does_not_exist', {}, agent).then(() => null, (error: unknown) => code(error))
    assert.equal(unknown, 'unknown_tool')
  } finally { await s.close() }
})

test('send and evaluate replay stable request IDs without repeating effects or reverting later ratings', async () => {
  const s = await setup(new ControlledCli())
  let reopened: AllmindApplication | undefined
  try {
    const { issueId } = await s.tools.call('dispatch', {
      requestId: 'replay-ticket', project: s.project.id, profileId: s.profile.id,
      title: 'Replay', description: 'No worker needed',
    }, agent) as { issueId: string }
    const send = { requestId: 'message-1', issueId, text: 'One instruction' }
    const [first, duplicate] = await Promise.all([s.tools.call('send', send, agent), s.tools.call('send', send, agent)])
    assert.deepEqual(duplicate, first)
    assert.equal(s.app.domain.listComments(issueId).length, 1)
    await assert.rejects(s.tools.call('send', { ...send, text: 'Different' }, agent), (error) => code(error) === 'idempotency_conflict')
    await assert.rejects(s.tools.call('send', { issueId, text: 'Missing key' }, agent), (error) => code(error) === 'invalid_input')

    const worker = { kind: 'worker' as const, id: 'fixture' }
    const claim = s.app.domain.claimReadyIssue(worker, { profileId: s.profile.id })!
    const delivery = s.app.domain.completeRun(worker, claim.run.id, claim.generation,
      { summary: 'Fixture', files: [], evidence: [], manifestSha256: 'a'.repeat(64) })
    const input = { requestId: 'rating-1', issueId, score: 5, comment: 'Initial' }
    const rating = await s.tools.call('evaluate', input, agent)
    await s.tools.call('evaluate', { ...input, requestId: 'rating-2', score: 3 }, agent)
    s.app.domain.acceptIssue({ kind: 'operator', id: agent.id }, issueId, delivery.id, s.app.domain.getIssue(issueId).version)
    assert.deepEqual(await s.tools.call('evaluate', input, agent), rating)
    assert.equal(s.app.domain.listEvaluations(issueId).length, 2)
    assert.equal(s.app.domain.getActiveEvaluation(issueId)?.score, 3)
    await assert.rejects(s.tools.call('evaluate', { ...input, score: 4 }, agent), (error) => code(error) === 'idempotency_conflict')

    await s.app.close()
    reopened = await AllmindApplication.open(join(s.root, 'data'), new ControlledCli())
    const tools = new AgentTools(reopened)
    assert.deepEqual(await tools.call('send', send, agent), first)
    assert.deepEqual(await tools.call('evaluate', input, agent), rating)
    assert.equal(reopened.domain.listComments(issueId).length, 1)
    assert.equal(reopened.domain.getActiveEvaluation(issueId)?.score, 3)
  } finally { await reopened?.close(); await s.close() }
})

test('dispatch replays frozen assets after their original source is removed', async () => {
  const s = await setup(new ControlledCli())
  try {
    const source = join(s.root, 'source.txt')
    await writeFile(source, 'original attachment')
    const input = { requestId: 'asset-replay', project: s.project.id, title: 'Assets', description: 'Read assets',
      references: [source], attachments: [{ name: 'source.txt', sourcePath: source }] }
    const first = await s.tools.call('dispatch', input, agent) as { issueId: string }
    await writeFile(source, 'changed attachment')
    assert.deepEqual(await s.tools.call('dispatch', input, agent), first)
    assert.equal(Buffer.from(s.app.domain.issueAttachmentBytes(first.issueId)[0]!.bytes).toString(), 'original attachment')
    await rm(source)
    assert.deepEqual(await s.tools.call('dispatch', input, agent), first)
    await assert.rejects(s.tools.call('dispatch', { ...input, title: 'Changed' }, agent), (error) => code(error) === 'idempotency_conflict')
    await assert.rejects(s.tools.call('dispatch', { ...input, requestId: 'new-assets' }, agent), (error) => code(error) === 'invalid_reference')
  } finally { await s.close() }
})
