import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import type { Issue, Profile, Project } from '@allmind/contracts'
import type { RunSpec } from '@allmind/plugin-runtime-dsh'
import { AgentTools } from '../src/agent.ts'
import { AllmindApplication } from '../src/application.ts'
import { AuthStore } from '../src/auth.ts'
import { handleHttpApi } from '../src/http.ts'

test('delivery review enforces permission and project scope before reading frozen bytes', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'allmind-review-http-'))
  const target = join(root, 'target')
  await mkdir(target)
  await writeFile(join(target, 'result.txt'), 'before\n')
  const runtime = {
    async start(spec: RunSpec) {
      return { runId: randomUUID(), sessionId: 'review-test', state: 'ready' as const, deliveryStatus: 'pending_acceptance' as const,
        events: (async function* () {})(), async send() { await writeFile(join(spec.cwd, 'result.txt'), 'after\n'); return { stopReason: 'end_turn' as const, promptEnded: true } },
        async answerPermission() {}, async cancel() {}, async close() {},
        done: Promise.resolve({ state: 'closed' as const, deliveryStatus: 'pending_acceptance' as const, stopReason: 'end_turn', exitCode: 0, signal: null, rangeExited: true }) }
    }, async closeAll() {},
  }
  const app = await AllmindApplication.open(join(root, 'data'), runtime)
  const actor = { kind: 'browser' as const, id: 'test', projectIds: null, permissions: null }
  const invoke = (op: string, input: Record<string, unknown>, key: string | null = null) => app.invoke(op, input, { actor, idempotencyKey: key })
  const auth = new AuthStore(join(root, 'data'))
  const server = createServer((req, res) => { void handleHttpApi(req, res, auth, app, new AgentTools(app), () => {}) })
  try {
    const project = await invoke('project.create', { name: 'Review', kind: 'files', rootPath: target }) as Project
    const profile = await invoke('profile.create', { name: 'Builder', avatarPresetId: 'default', providerRef: 'fake', modelId: 'fake-model', reasoningEffort: null }) as Profile
    app.start()
    const issue = await invoke('issue.create', { projectId: project.id, title: 'Change', description: 'Change result', acceptanceCriteria: [], dispatch: { mode: 'require', profileId: profile.id }, requesterRef: 'test' }, 'review-http') as Issue
    let detail = app.domain.getIssueDetail(issue.id)
    const deadline = Date.now() + 8_000
    while (detail.issue.status !== 'awaiting_review') {
      if (Date.now() > deadline || detail.issue.status === 'failed') assert.fail(JSON.stringify(detail))
      await new Promise((resolve) => setTimeout(resolve, 40))
      detail = app.domain.getIssueDetail(issue.id)
    }
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const url = `http://127.0.0.1:${address.port}/api/v1/deliveries/${detail.deliveries[0]!.id}/review?path=result.txt`
    const get = (token?: string) => fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} })
    // A no-token loopback request is the local operator.
    assert.equal((await get()).status, 200)
    assert.equal((await get(auth.createToken([project.id], ['issue.read']).token)).status, 403)
    assert.equal((await get(auth.createToken(['other-project'], ['delivery.read']).token)).status, 403)
    const allowed = auth.createToken([project.id], ['delivery.read'])
    const response = await get(allowed.token)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual((await response.json() as { data: unknown }).data, { path: 'result.txt', kind: 'modified', before: 'before\n', after: 'after\n', binary: false, truncated: false, unavailableReason: null })
    assert.equal((await fetch(url.replace('result.txt', '..%2Fresult.txt'), { headers: { authorization: `Bearer ${allowed.token}` } })).status, 400)
    const issueOnly = auth.createToken([project.id], ['issue.read'])
    const both = auth.createToken([project.id], ['issue.read', 'delivery.read'])
    const agentUrl = `http://127.0.0.1:${address.port}/api/v1/agent/get_result`
    const agentResult = (token: string, path?: string) => fetch(agentUrl, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueId: issue.id, ...(path !== undefined ? { path } : {}) }) })
    assert.equal((await agentResult(issueOnly.token)).status, 200, 'issue summaries remain readable')
    for (const path of ['result.txt', '../result.txt']) {
      const denied = await agentResult(issueOnly.token, path)
      assert.equal(denied.status, 403)
      assert.equal((await denied.json() as { error: { code: string } }).error.code, 'permission_denied')
    }
    const agentAllowed = await agentResult(both.token, 'result.txt')
    assert.equal(agentAllowed.status, 200)
    assert.equal((await agentAllowed.json() as { data: { after: string } }).data.after, 'after\n')
    assert.equal((await agentResult(auth.createToken(['other-project'], ['*']).token, 'result.txt')).status, 403)
    const readActor = { kind: 'token' as const, id: 'direct', projectIds: [project.id], permissions: ['issue.read'] }
    for (const read of [
      () => app.readDeliveryFile(readActor, detail.deliveries[0]!.id, 'result.txt'),
      () => app.reviewDeliveryFile(readActor, detail.deliveries[0]!.id, 'result.txt'),
      () => app.readCheckpointFile(readActor, 'unknown-checkpoint', 'result.txt'),
    ]) await assert.rejects(read(), (error: unknown) => (error as { code: string }).code === 'permission_denied')
    for (const allowedActor of [actor, { ...actor, kind: 'agent' as const }, { ...readActor, permissions: ['*'] }]) {
      assert.equal((await app.reviewDeliveryFile(allowedActor, detail.deliveries[0]!.id, 'result.txt')).after, 'after\n')
    }
    const accepted = await invoke('issue.accept', { issueId: issue.id, deliveryId: detail.deliveries[0]!.id, expectedIssueVersion: detail.issue.version }) as Issue
    const projectedApplied = async () => ((await invoke('issue.list', { projectId: project.id })) as { items: Issue[] }).items.find(item => item.id === issue.id)?.applied ?? null
    assert.equal(await projectedApplied(), null)
    const marked = await invoke('issue.markApplied', { issueId: issue.id, expectedIssueVersion: accepted.version }, 'review-applied') as Issue
    assert.ok(marked.applied)
    assert.ok(await projectedApplied())
    // Marking never writes project bytes.
    assert.equal(await readFile(join(target, 'result.txt'), 'utf8'), 'before\n')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await app.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
