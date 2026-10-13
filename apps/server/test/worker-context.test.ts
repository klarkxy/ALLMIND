import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import type { Issue, Profile, Project } from '@lachesis/contracts'
import type { DshAcpExecutor, RunHandle, RunSpec } from '@lachesis/plugin-runtime-dsh'
import { AgentTools, type AgentStatus } from '../src/agent.ts'
import { AuthStore } from '../src/auth.ts'
import { LachesisApplication } from '../src/application.ts'
import { handleHttpApi } from '../src/http.ts'

const exec = promisify(execFile)
const operator = { kind: 'browser' as const, id: 'operator', projectIds: null, permissions: null }
const domainOperator = { kind: 'operator' as const, id: 'operator' }
const domainWorker = { kind: 'worker' as const, id: 'test-worker' }

class ContextWorker implements DshAcpExecutor {
  onSend: (spec: RunSpec, prompt: string) => Promise<void> = async () => {}
  onStart: (() => Promise<void>) | undefined
  onCancel: (() => Promise<void>) | undefined
  async checkReadiness() { return { ready: true, code: null, diagnostic: null } }
  executionPolicySupport() { return { supported: true, diagnostic: null } }
  async start(spec: RunSpec): Promise<RunHandle> {
    await this.onStart?.()
    const onSend = this.onSend
    const onCancel = this.onCancel
    const access = JSON.parse(await readFile(join(spec.cwd, '.lachesis-refs/.context/access.json'), 'utf8'))
    return {
      runId: 'fixture', sessionId: 'fresh-session', state: 'ready', deliveryStatus: 'none',
      events: (async function* () {
        // Even a worker accidentally echoing its exact token must not persist it.
        yield { type: 'acp_update' as const, sessionId: 'fresh-session', update: {
          sessionUpdate: 'agent_message_chunk' as const, content: { type: 'text' as const, text: `Report ${access.token}` },
        } }
      })(),
      async send(prompt) { await onSend(spec, prompt); return { stopReason: 'end_turn', promptEnded: true } },
      async answerPermission() {}, async cancel() { await onCancel?.() }, async close() {},
      done: Promise.resolve({ state: 'closed', deliveryStatus: 'pending_acceptance', stopReason: 'end_turn',
        exitCode: 0, signal: null, rangeExited: true }),
    }
  }
  async closeAll() {}
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'lachesis-context-flow-'))
  const target = join(root, 'target')
  await mkdir(target)
  const runtime = new ContextWorker()
  const app = await LachesisApplication.open(join(root, 'data'), runtime)
  const auth = new AuthStore(join(root, 'data'))
  const tools = new AgentTools(app)
  const errors: unknown[] = []
  const server: Server = createServer((req, res) => { void handleHttpApi(req, res, auth, app, tools, (error) => errors.push(error)) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const tokens: string[] = []
  app.supervisor.setWorkerReadAccess((issue, run) => {
    const access = auth.createWorkerToken(issue.projectId, run.id)
    tokens.push(access.token)
    return { baseUrl, ...access }
  })
  const invoke = (operation: string, input: Record<string, unknown>) => app.invoke(operation, input, { actor: operator, idempotencyKey: null })
  const project = await invoke('project.create', { name: 'Context', kind: 'files', rootPath: target }) as Project
  const profile = await invoke('profile.create', { name: 'Reader', avatarPresetId: 'default', providerRef: 'fixture', modelId: 'fixture', reasoningEffort: null }) as Profile
  const dispatch = (title: string, extra: Record<string, unknown> = {}) => tools.call('dispatch', {
    requestId: title, project: project.id, title, description: 'Implement this ticket', profileId: profile.id, ...extra,
  }, operator) as Promise<{ issueId: string }>
  const helper = async (cwd: string, ...args: string[]) => JSON.parse((await exec(process.execPath,
    ['.lachesis-refs/.context/read.mjs', ...args], { cwd, windowsHide: true })).stdout)
  const post = async (token: string, tool: string, input: unknown) => fetch(`${baseUrl}/api/v1/agent/${tool}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  })
  return { app, tools, auth, runtime, project, profile, dispatch, helper, post, tokens, target, root, invoke, errors,
    async close() { await app.close(); auth.revokeWorkerTokens(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) } }
}

test('fresh workers receive history, read live peers through helper, and cannot mutate with read credentials', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    let firstIssue = ''
    s.runtime.onSend = async (spec, prompt) => {
      assert.match(prompt, /handoff.json/)
      const handoff = JSON.parse(await readFile(join(spec.cwd, '.lachesis-refs/.context/handoff.json'), 'utf8'))
      firstIssue = handoff.issue.id
      const issue = s.app.domain.getIssue(firstIssue)
      const run = s.app.domain.getRun(issue.currentRunId!)
      const comment = s.app.domain.addIssueComment(domainOperator, firstIssue, 'Keep the old format', { key: 'old-comment', body: {} })
      s.app.domain.markCommentDelivered(comment.id)
      const message = s.app.domain.addRunMessage(domainOperator, run.run.id, 'Keep UTF-8 encoding')
      s.app.domain.markRunMessageDelivered(message.id)
      const question = s.app.domain.askQuestion(domainWorker, run.run.id, run.facts.generation, [{ id: 'format', text: 'Which output format?', required: true }])
      s.app.domain.answerQuestion(domainOperator, run.run.id, question.id, { format: 'JSON only' })
      await writeFile(join(spec.cwd, 'result.txt'), 'original')
    }
    const first = await s.dispatch('source')
    const done = await s.tools.call('wait', { issueId: first.issueId, timeoutSec: 20 }, operator) as AgentStatus
    assert.equal(done.status, 'awaiting_review')
    const original = s.app.domain.getIssueDetail(first.issueId).deliveries[0]!
    assert.deepEqual(original.files.map((file) => file.path), ['result.txt'])
    assert.ok(!original.finalResponse?.includes(s.tokens[0]!))
    assert.match(original.finalResponse ?? '', /\[redacted\]/)
    assert.equal((await s.post(s.tokens[0]!, 'get_issue', { issueId: first.issueId })).status, 401)

    const otherPath = join(s.root, 'other')
    await mkdir(otherPath)
    const other = await s.invoke('project.create', { name: 'Other', kind: 'files', rootPath: otherPath }) as Project
    let nextWorkspace = ''
    s.runtime.onSend = async (spec) => {
      nextWorkspace = spec.cwd
      const refs = JSON.parse(await readFile(join(spec.cwd, '.lachesis-refs/.context/handoff.json'), 'utf8'))
      assert.equal(refs.relatedIssues[0].deliveryId, original.id)
      const found = await s.helper(spec.cwd, 'search', 'source')
      assert.equal(found.items[0].issueId, first.issueId)
      const history = await s.helper(spec.cwd, 'history', first.issueId)
      assert.match(history.text, /Keep the old format/)
      assert.match(history.text, /Keep UTF-8 encoding/)
      assert.match(history.text, /JSON only/)
      const result = await s.helper(spec.cwd, 'result', first.issueId, original.id)
      assert.equal(result.deliveryId, original.id)
      const token = s.tokens.at(-1)!
      assert.equal((await s.post(token, 'search_issues', { projectId: other.id })).status, 403)
      for (const [tool, input] of [
        ['cancel', { issueId: first.issueId }],
        ['accept', { issueId: first.issueId }],
        ['dispatch', { project: s.project.id, title: 'bad', description: 'bad', requestId: 'bad' }],
      ] as const) assert.equal((await s.post(token, tool, input)).status, 403)
      await writeFile(join(spec.cwd, 'follow-up.txt'), 'read complete')
    }
    const linked = await s.dispatch('reader', { relatedIssues: [{ issueId: first.issueId }] })
    assert.equal((await s.tools.call('wait', { issueId: linked.issueId, timeoutSec: 20 }, operator) as AgentStatus).status, 'awaiting_review')
    assert.equal((await s.post(s.tokens.at(-1)!, 'get_issue', { issueId: linked.issueId })).status, 401)
    await assert.rejects(readFile(join(nextWorkspace, '.lachesis-refs/.context/access.json')))
    assert.deepEqual(s.app.domain.getIssueDetail(linked.issueId).deliveries[0]!.files.map((file) => file.path), ['follow-up.txt'])

    s.runtime.onSend = async (spec) => {
      const history = await readFile(join(spec.cwd, '.lachesis-refs/.context/history.json'), 'utf8')
      assert.match(history, /Keep the old format/)
      assert.match(history, /Keep UTF-8 encoding/)
      assert.match(history, /JSON only/)
      const handoff = JSON.parse(await readFile(join(spec.cwd, '.lachesis-refs/.context/handoff.json'), 'utf8'))
      assert.equal(handoff.sourceDelivery.deliveryId, original.id)
      assert.equal(await readFile(join(spec.cwd, 'result.txt'), 'utf8'), 'original')
      await writeFile(join(spec.cwd, 'result.txt'), 'revised')
    }
    await s.tools.call('rework', { issueId: firstIssue, instructions: 'Revise the original result' }, operator)
    assert.equal((await s.tools.call('wait', { issueId: firstIssue, timeoutSec: 20 }, operator) as AgentStatus).status, 'awaiting_review')
    const sourceRun = s.app.domain.getRun(s.app.domain.getIssue(firstIssue).currentRunId!).run
    assert.ok(sourceRun.inputBinding?.handoff?.deliveryIds.includes(original.id))
    assert.equal(s.app.domain.getIssue(linked.issueId).relatedIssues?.[0]?.deliveryId, original.id)
    assert.deepEqual(s.errors, [])
  } finally { await s.close() }
})

test('context chunks are lossless and reject continuation after source changes', { timeout: 30_000 }, async () => {
  const s = await setup()
  try {
    const issue = s.app.domain.createIssue(domainOperator, { projectId: s.project.id, title: 'large', description: '甲乙'.repeat(10_000),
      acceptanceCriteria: [], dispatch: { mode: 'require', profileId: s.profile.id }, requesterRef: 'test' }, { key: 'large', body: {} })
    const scoped = { kind: 'token' as const, id: 'read', projectIds: [s.project.id], permissions: ['issue.read'] }
    let offset = 0
    let expectedSha256: string | undefined
    let joined = ''
    for (;;) {
      const chunk = await s.tools.call('get_issue', { issueId: issue.id, limit: 997, offset, expectedSha256 }, scoped) as { text: string; nextOffset: number | null; sha256: string }
      joined += chunk.text
      expectedSha256 = chunk.sha256
      if (chunk.nextOffset === null) break
      offset = chunk.nextOffset
    }
    assert.equal(JSON.parse(joined).issue.description, issue.description)
    const old = await s.tools.call('get_issue', { issueId: issue.id, section: 'history' }, scoped) as { sha256: string }
    s.app.domain.addIssueComment(domainOperator, issue.id, 'new requirement', { key: 'changed', body: {} })
    await assert.rejects(s.tools.call('get_issue', { issueId: issue.id, section: 'history', expectedSha256: old.sha256 }, scoped), /changed/)
  } finally { await s.close() }
})

test('worker startup failure revokes its issued capability', { timeout: 30_000 }, async () => {
  const s = await setup()
  try {
    s.runtime.onStart = async () => { throw new Error('start failed') }
    const issue = await s.dispatch('startup-failure')
    assert.equal((await s.tools.call('wait', { issueId: issue.issueId, timeoutSec: 20 }, operator) as AgentStatus).status, 'failed')
    assert.equal(s.tokens.length, 1)
    assert.equal((await s.post(s.tokens[0]!, 'get_issue', { issueId: issue.issueId })).status, 401)
  } finally { await s.close() }
})

test('cancellation revokes reads before waiting for the worker to exit', { timeout: 30_000 }, async () => {
  const s = await setup()
  let release: () => void = () => {}
  try {
    let started: () => void = () => {}
    const ready = new Promise<void>((resolve) => { started = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    s.runtime.onSend = async () => { started(); await gate }
    const created = await s.dispatch('cancel-context')
    await ready
    const token = s.tokens.at(-1)!
    assert.equal((await s.post(token, 'get_issue', { issueId: created.issueId })).status, 200)
    s.runtime.onCancel = undefined // The handle captured the callback at start.
    const pending = s.tools.call('cancel', { issueId: created.issueId }, operator)
    // Cancellation enters synchronously up to closing the handle; a request made
    // while send() is still gated must already lose its capability.
    await pending
    assert.equal((await s.post(token, 'get_issue', { issueId: created.issueId })).status, 401)
    release()
  } finally { release(); await s.close() }
})
