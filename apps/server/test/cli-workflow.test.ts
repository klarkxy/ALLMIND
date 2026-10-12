import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Application, Issue, Profile, Project } from '@lachesis/contracts'
import type { DshAcpExecutor, RunHandle, RunSpec } from '@lachesis/plugin-runtime-dsh'
import { LachesisApplication } from '../src/application.ts'

const browser = { kind: 'browser' as const, id: 'cli-test', projectIds: null, permissions: null }

class ControlledCli implements DshAcpExecutor {
  readonly starts: RunSpec[] = []
  constructor(private readonly exitCode = 0) {}
  executionPolicySupport() { return { supported: true, diagnostic: null } }
  async checkReadiness(spec: Pick<RunSpec, 'harnessId' | 'harnessConfig'>) {
    return spec.harnessConfig?.command?.toString().includes('missing-cli')
      ? { ready: false, code: 'cli_missing', diagnostic: 'CLI is not installed' }
      : { ready: true, code: null, diagnostic: null }
  }
  async start(spec: RunSpec): Promise<RunHandle> {
    this.starts.push(spec)
    const exitCode = this.exitCode
    return {
      runId: 'controlled', sessionId: 'session', state: 'ready', deliveryStatus: 'none', processFacts: undefined,
      route: { provider: spec.provider, model: spec.model || 'cli-default', modelOptionValue: spec.model || 'cli-default',
        configOptions: [{ id: 'reasoning_effort', name: 'Effort', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] }] },
      events: (async function* () {})(),
      async send() { await writeFile(join(spec.cwd, 'result.txt'), 'CLI result\n'); return { stopReason: 'end_turn', promptEnded: true } },
      async answerPermission() {}, async cancel() {}, async close() {},
      done: Promise.resolve({ state: 'closed', deliveryStatus: 'pending_acceptance', stopReason: 'end_turn', exitCode, signal: null, rangeExited: true }),
    }
  }
  async closeAll() {}
}

async function setup(runtime: ControlledCli) {
  const root = await mkdtemp(join(tmpdir(), 'lachesis-cli-workflow-'))
  const target = join(root, 'target')
  await mkdir(target)
  const app = await LachesisApplication.open(join(root, 'data'), runtime)
  const invoke = (operation: string, input: Record<string, unknown>, key: string | null = null) => app.invoke(operation, input, { actor: browser, idempotencyKey: key })
  const project = await invoke('project.create', { name: 'CLI', kind: 'files', rootPath: target }) as Project
  const profile = await invoke('profile.create', { name: 'CLI', avatarPresetId: 'default', harnessId: 'codex-cli', modelId: '', configJson: '{}' }) as Profile
  const create = async (profileId: string) => await invoke('issue.create', { projectId: project.id, title: 'CLI work', description: 'Write result.txt', acceptanceCriteria: [],
    dispatch: { mode: 'require', profileId }, requesterRef: 'test', attendance: 'bounded-unattended' }, crypto.randomUUID()) as Issue
  const finish = async (issue: Issue, status: string) => {
    const deadline = Date.now() + 8_000
    while (app.domain.getIssue(issue.id).status !== status) {
      if (Date.now() > deadline) assert.fail(`Expected ${status}, got ${app.domain.getIssue(issue.id).status}`)
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    return app.domain.getIssueDetail(issue.id)
  }
  const close = async () => { await app.close(); await rm(root, { recursive: true, force: true }) }
  return { app, invoke, project, profile, create, finish, target, close }
}

test('CLI snapshot reaches the runtime and only explicit application changes the target', async () => {
  const runtime = new ControlledCli()
  const s = await setup(runtime)
  try {
    s.app.start()
    const issue = await s.create(s.profile.id)
    const detail = await s.finish(issue, 'awaiting_review')
    assert.equal(runtime.starts[0]!.harnessId, 'codex-cli')
    assert.deepEqual(runtime.starts[0]!.harnessConfig?.command, ['codex'])
    assert.equal(runtime.starts[0]!.sandbox?.boundaryMode, 'trusted-host')
    await assert.rejects(readFile(join(runtime.starts[0]!.dshHome, 'cordis.patch.yml')))
    await assert.rejects(readFile(join(s.target, 'result.txt')))
    const delivery = detail.deliveries[0]!
    const accepted = await s.invoke('issue.accept', { issueId: issue.id, deliveryId: delivery.id, expectedIssueVersion: detail.issue.version }) as Issue
    const candidate = await s.invoke('application.prepare', { issueId: issue.id, deliveryId: delivery.id, expectedIssueVersion: accepted.version }, 'prepare') as Application
    assert.equal(candidate.status, 'ready')
    await assert.rejects(readFile(join(s.target, 'result.txt')))
    await s.invoke('application.apply', { applicationId: candidate.id, expectedTarget: candidate.expectedTarget }, 'apply')
    assert.equal(await readFile(join(s.target, 'result.txt'), 'utf8'), 'CLI result\n')
  } finally { await s.close() }
})

test('a nonzero CLI exit after end_turn cannot publish a delivery', async () => {
  const s = await setup(new ControlledCli(7))
  try {
    s.app.start()
    const detail = await s.finish(await s.create(s.profile.id), 'failed')
    assert.equal(detail.deliveries.length, 0)
    await assert.rejects(readFile(join(s.target, 'result.txt')))
  } finally { await s.close() }
})

test('missing CLI affects its Run and does not block a healthy profile in the same project', async () => {
  const s = await setup(new ControlledCli())
  try {
    const missing = await s.invoke('profile.create', { name: 'Missing', avatarPresetId: 'default', harnessId: 'kimi-acp', modelId: '', configJson: '{"command":["missing-cli"]}' }) as Profile
    s.app.start()
    const failed = await s.finish(await s.create(missing.id), 'failed')
    assert.equal(failed.deliveries.length, 0)
    assert.equal(s.app.domain.getProjectDispatchState(s.project.id).environmentBlock, null)
    const detail = await s.finish(await s.create(s.profile.id), 'awaiting_review')
    assert.equal(detail.deliveries.length, 1)
  } finally { await s.close() }
})

test('CLI capability probe uses its own identity and defaults without sending a prompt', async () => {
  const runtime = new ControlledCli()
  const s = await setup(runtime)
  try {
    const result = await s.invoke('profile.capabilities', { harnessId: 'kimi-acp', providerRef: '', modelId: '', configJson: '{}' })
    assert.deepEqual(result, { providerRef: 'kimi', modelId: 'cli-default', reasoningOptions: [{ value: 'low', name: 'Low' }] })
    assert.equal(runtime.starts[0]!.harnessId, 'kimi-acp')
    assert.equal(runtime.starts[0]!.sandbox?.boundaryMode, 'trusted-host')
  } finally { await s.close() }
})
