import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import type { Issue, Profile, Project } from '@lachesis/contracts'
import type { DshAcpExecutor, RunHandle, RunSpec } from '@lachesis/plugin-runtime-dsh'
import { AgentTools, type AgentStatus } from '../src/agent.ts'
import { LachesisApplication } from '../src/application.ts'
import { AuthStore } from '../src/auth.ts'
import { handleHttpApi } from '../src/http.ts'

const run = promisify(execFile)
const browser = { kind: 'browser' as const, id: 'applied-test', projectIds: null, permissions: null }
const agent = { kind: 'agent' as const, id: 'local-agent', projectIds: null, permissions: null }
const code = (error: unknown) => (error as { code?: string }).code

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd: dir })
  return stdout.trim()
}

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await git(dir, ['init', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'test@lachesis.local'])
  await git(dir, ['config', 'user.name', 'Lachesis Test'])
  await git(dir, ['config', 'commit.gpgsign', 'false'])
}

class Controlled implements DshAcpExecutor {
  async checkReadiness() { return { ready: true, code: null, diagnostic: null } }
  async start(spec: RunSpec): Promise<RunHandle> {
    return {
      runId: 'controlled', sessionId: 'session', state: 'ready', deliveryStatus: 'none', processFacts: undefined,
      route: undefined, events: (async function* () {})(),
      async send() { await writeFile(join(spec.cwd, 'result.txt'), 'worker result\n'); return { stopReason: 'end_turn', promptEnded: true } },
      async answerPermission() {}, async cancel() {}, async close() {},
      done: Promise.resolve({ state: 'closed', deliveryStatus: 'pending_acceptance',
        stopReason: 'end_turn', exitCode: 0, signal: null, rangeExited: true }),
    }
  }
  async closeAll() {}
}

async function setup(kind: 'files' | 'git') {
  const root = await mkdtemp(join(tmpdir(), 'lachesis-applied-'))
  const target = join(root, 'target')
  await mkdir(target)
  if (kind === 'git') {
    await initRepo(target)
    await writeFile(join(target, 'base.txt'), 'base\n')
    await git(target, ['add', '-A'])
    await git(target, ['commit', '-m', 'init'])
  }
  const app = await LachesisApplication.open(join(root, 'data'), new Controlled())
  const tools = new AgentTools(app)
  const invoke = (operation: string, input: Record<string, unknown>, key: string | null = null) =>
    app.invoke(operation, input, { actor: browser, idempotencyKey: key })
  const project = await invoke('project.create', { name: 'Applied', kind, rootPath: target,
    ...(kind === 'git' ? { targetBranch: 'main' } : {}) }) as Project
  const profile = await invoke('profile.create', { name: 'Builder', avatarPresetId: 'default',
    providerRef: 'fake', modelId: 'fake-model', reasoningEffort: null }) as Profile
  const deliver = async (issue: Issue) => {
    const deadline = Date.now() + 15_000
    for (;;) {
      const detail = app.domain.getIssueDetail(issue.id)
      if (detail.issue.status === 'awaiting_review') return detail
      if (detail.issue.status === 'failed' || Date.now() > deadline) assert.fail(`Run did not deliver: ${detail.issue.status}`)
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
  }
  const close = async () => { await app.close(); await rm(root, { recursive: true, force: true }) }
  return { app, tools, invoke, project, profile, target, root, deliver, close }
}

test('git projects require the applied revision to be a commit on the target branch', { timeout: 60_000 }, async () => {
  const s = await setup('git')
  try {
    s.app.start()
    const issue = await s.invoke('issue.create', { projectId: s.project.id, title: 'Work',
      description: 'Write result.txt', acceptanceCriteria: [], dispatch: { mode: 'require', profileId: s.profile.id },
      requesterRef: 'test' }, 'git-issue') as Issue
    const detail = await s.deliver(issue)
    const accepted = await s.invoke('issue.accept', { issueId: issue.id,
      deliveryId: detail.deliveries[0]!.id, expectedIssueVersion: detail.issue.version }) as Issue

    const mark = (revision?: unknown, version = accepted.version) =>
      s.invoke('issue.markApplied', { issueId: issue.id, ...(revision === undefined ? {} : { revision }),
        expectedIssueVersion: version }, randomUUID())
    assert.equal(await mark().then(() => null, (error: unknown) => code(error)), 'invalid_input')
    assert.equal(await mark('deadbeef'.repeat(5)).then(() => null, (error: unknown) => code(error)), 'invalid_revision')
    assert.equal(await mark('no-such-ref').then(() => null, (error: unknown) => code(error)), 'invalid_revision')

    // A commit that exists but is not on the target branch is rejected.
    const head = await git(s.target, ['rev-parse', 'HEAD'])
    await git(s.target, ['checkout', '-b', 'side'])
    await writeFile(join(s.target, 'side.txt'), 'side\n')
    await git(s.target, ['add', '-A'])
    await git(s.target, ['commit', '-m', 'side'])
    const side = await git(s.target, ['rev-parse', 'HEAD'])
    await git(s.target, ['checkout', 'main'])
    assert.equal(await mark(side).then(() => null, (error: unknown) => code(error)), 'invalid_revision')

    // A commit on the target branch is stored as its full SHA.
    const short = head.slice(0, 8)
    const marked = await mark(short) as Issue
    assert.equal(marked.applied?.revision, head)
    assert.equal(await readFile(join(s.target, 'result.txt'), 'utf8').then(() => 'exists', () => 'absent'), 'absent')
  } finally { await s.close() }
})

test('files projects reject a revision and agent accept with applied marks the issue', { timeout: 30_000 }, async () => {
  const s = await setup('files')
  try {
    s.app.start()
    const dispatched = await s.tools.call('dispatch', {
      requestId: 'req-applied', project: s.project.id, title: 'Markable', description: 'Write result.txt',
      profileId: s.profile.id,
    }, agent) as { issueId: string }
    const finished = await s.tools.call('wait', { issueId: dispatched.issueId, timeoutSec: 15 }, agent) as AgentStatus
    assert.equal(finished.status, 'awaiting_review')

    // Files projects take no revision.
    const bad = await s.tools.call('mark_applied', { issueId: dispatched.issueId, revision: 'abc' }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(bad, 'invalid_input')

    const accepted = await s.tools.call('accept', { issueId: dispatched.issueId, applied: true }, agent) as Issue
    assert.equal(accepted.status, 'accepted')
    assert.ok(accepted.applied)
    assert.equal(accepted.applied?.revision, null)

    const checked = await s.tools.call('check', { issueId: dispatched.issueId }, agent) as AgentStatus
    assert.ok(checked.applied)
    await assert.rejects(readFile(join(s.target, 'result.txt')))
  } finally { await s.close() }
})

test('removed integration and application routes return 404', { timeout: 30_000 }, async () => {
  const s = await setup('files')
  const auth = new AuthStore(join(s.root, 'data'))
  const server = createServer((req, res) => { void handleHttpApi(req, res, auth, s.app, s.tools, () => {}) })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const post = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: '{}' })
      return { status: response.status, body: await response.json() as { error?: { message?: string } } }
    }
    const get = async (path: string) =>
      (await fetch(`http://127.0.0.1:${address.port}${path}`)).status
    assert.equal((await post(`/api/v1/issues/${randomUUID()}/integrations`)).status, 404)
    assert.equal((await post(`/api/v1/applications/${randomUUID()}/apply`)).status, 404)
    assert.equal(await get(`/api/v1/applications/${randomUUID()}`), 404)
    assert.equal(await get(`/api/v1/applications/${randomUUID()}/verification`), 404)
    // The marker route exists: a ghost issue reaches the operation, not the route table.
    const marker = await post(`/api/v1/issues/${randomUUID()}/applied`)
    assert.notEqual(marker.body.error?.message, 'Unknown API route')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await s.close()
  }
})
