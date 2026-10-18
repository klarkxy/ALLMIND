import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import type { Profile } from '@allmind/contracts'
import type { DshAcpExecutor, RunEvent, RunHandle, RunSpec, RouteSelection } from '@allmind/plugin-runtime-dsh'
import { RangeExitUnconfirmedError } from '@allmind/plugin-runtime-dsh'
import { RunSupervisor, type ExecutorProbeReport } from '@allmind/plugin-scheduler'
import { openDomain } from '@allmind/plugin-domain'
import { Workspace } from '@allmind/plugin-workspace'
import { AgentTools } from '../src/agent.ts'
import { AllmindApplication } from '../src/application.ts'

const agent = { kind: 'agent' as const, id: 'local-agent', projectIds: null, permissions: null }
const ctx = { actor: agent, idempotencyKey: null }
const sleep = (ms: number) => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms))
const waitFor = async (condition: () => boolean, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the probe condition')
    await sleep(25)
  }
}

const acpRoute = (spec: RunSpec): RouteSelection => ({
  provider: spec.provider,
  model: spec.model || 'default-model',
  modelOptionValue: spec.model || 'default-model',
  configOptions: [
    { id: 'mode', name: 'Mode', type: 'select', category: 'mode', currentValue: 'default',
      options: [{ value: 'default', name: 'default' }] },
    { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'default-model',
      options: [{ value: 'default-model', name: 'Default' }, { value: 'other-model', name: 'Other' }] },
    { id: 'reasoning_effort', name: 'Effort', type: 'select', category: 'reasoning_effort', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  ] as RouteSelection['configOptions'],
  availableModels: [{ modelId: 'session-only-model', name: 'Session' }],
  currentModelId: 'default-model',
})

const minimaxRoute = (): RouteSelection => ({
  provider: 'minimax',
  model: '',
  modelOptionValue: 'm:minimax:X:u',
  configOptions: [
    { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'm:minimax:X:u',
      options: [
        { value: 'm:minimax:X:u', name: 'X' },
        { value: 'm:minimax:X:v:thinking', name: 'X thinking' },
        { value: 'm:minimax:Unrelated:u', name: 'Unrelated' },
      ] },
  ] as RouteSelection['configOptions'],
})

function fakeHub() {
  const items: RunEvent[] = []
  const waiters: Array<() => void> = []
  return {
    emit(event: RunEvent) { items.push(event); waiters.shift()?.() },
    async *iterate(): AsyncGenerator<RunEvent> {
      let index = 0
      for (;;) {
        while (index < items.length) yield items[index++]!
        await new Promise<void>((resolvePromise) => waiters.push(resolvePromise))
      }
    },
  }
}

interface FakePlan {
  gate?: Promise<void>
  startError?: string | Error
  exitConfirmed?: boolean
  failEffort?: boolean
  liveError?: boolean
  routeFor?: (spec: RunSpec) => RouteSelection
}

class FakeExecutor implements DshAcpExecutor {
  readonly starts: RunSpec[] = []
  readonly sent: string[] = []
  readonly sentEfforts: Array<string | null> = []
  constructor(private readonly plan: FakePlan = {}) {}

  async start(spec: RunSpec): Promise<RunHandle> {
    this.starts.push(spec)
    if (this.plan.gate) await this.plan.gate
    if (this.plan.startError) throw this.plan.startError instanceof Error ? this.plan.startError : new Error(this.plan.startError)
    if (this.plan.failEffort && spec.reasoningEffort) {
      throw new Error(`kimi does not advertise reasoning effort ${spec.reasoningEffort} for this model`)
    }
    const route = (this.plan.routeFor ?? acpRoute)(spec)
    const hub = fakeHub()
    const sent = this.sent
    const sentEfforts = this.sentEfforts
    const liveError = this.plan.liveError
    return {
      runId: `run-${this.starts.length}`,
      sessionId: 'fake-session',
      state: 'ready',
      deliveryStatus: 'none',
      route,
      processFacts: undefined,
      events: hub.iterate(),
      async send(text: string) {
        sent.push(text)
        sentEfforts.push(spec.reasoningEffort ?? null)
        if (liveError) throw new Error('model endpoint unreachable')
        hub.emit({ type: 'acp_update', sessionId: 'fake-session', update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } as RunEvent)
        hub.emit({ type: 'prompt_ended', stopReason: 'end_turn' })
        return { stopReason: 'end_turn', promptEnded: true }
      },
      async answerPermission() {},
      async cancel() {},
      async close() {},
      done: Promise.resolve({ state: 'closed', deliveryStatus: 'none', exitCode: 0, signal: null,
        rangeExited: this.plan.exitConfirmed ?? true }),
    }
  }

  async closeAll() {}
}

test('default-model live probes send once only after the explicit effort is confirmed', async () => {
  const executor = new FakeExecutor()
  const s = await setup(executor)
  try {
    const report = await s.tools.call('probe_executor', { harnessId: 'kimi-acp', reasoningEffort: 'high', live: true }, agent) as ExecutorProbeReport
    assert.equal(report.stages.reasoning.status, 'passed')
    assert.equal(report.stages.liveRequest.status, 'passed')
    assert.deepEqual(executor.sentEfforts, ['high'])
    assert.equal(executor.starts[0]!.reasoningEffort, undefined, 'catalog must not use the requested effort or prompt')
    assert.equal(executor.starts.length, 2)
  } finally { await s.close() }
})

test('an unsupported default-model effort never sends a live request', async () => {
  const executor = new FakeExecutor({ failEffort: true })
  const s = await setup(executor)
  try {
    const report = await s.tools.call('probe_executor', { harnessId: 'kimi-acp', reasoningEffort: 'high', live: true }, agent) as ExecutorProbeReport
    assert.equal(report.stages.reasoning.status, 'failed')
    assert.equal(report.stages.liveRequest.status, 'skipped')
    assert.equal(report.stages.login.status, 'unverified')
    assert.deepEqual(executor.sent, [])
  } finally { await s.close() }
})

test('a profile live check sends once on its configured default-model effort', async () => {
  const executor = new FakeExecutor()
  const s = await setup(executor)
  try {
    const profile = await s.tools.call('create_profile', {
      requestId: 'default-effort', name: 'Default effort', harnessId: 'kimi-acp', modelId: '', reasoningEffort: 'high',
    }, agent) as Profile
    const report = await s.tools.call('check_profile', { profileId: profile.id, live: true }, agent) as { status: string }
    assert.equal(report.status, 'ready')
    assert.deepEqual(executor.sentEfforts, ['high'])
  } finally { await s.close() }
})

test('unconfirmed probe startup preserves evidence and rejects queued and subsequent probes', async () => {
  const executor = new FakeExecutor({ startError: new RangeExitUnconfirmedError('startup range exit unconfirmed') })
  const s = await setupUnconfirmed(executor)
  try {
    const calls = await Promise.allSettled([
      s.tools.call('probe_executor', { harnessId: 'kimi-acp' }, agent),
      s.tools.call('probe_executor', { harnessId: 'kimi-acp' }, agent),
    ])
    assert.ok(calls.every((result) => result.status === 'rejected'
      && (result.reason as { code?: string }).code === 'range_unconfirmed'))
    assert.equal(executor.starts.length, 1)
    const probes = await readdir(join(s.root, 'data', 'profile-probes'))
    assert.equal(probes.length, 1, 'unconfirmed probe directory must remain')
    const denied = await s.tools.call('list_executors', {}, agent).then(() => null, (error: unknown) => error)
    assert.equal((denied as { code: string }).code, 'range_unconfirmed')
  } finally {
    await assert.rejects(s.app.close(), /could not confirm worker range exit/)
    assert.equal(s.retained(), true)
    await s.closeFixture()
  }
})

test('unconfirmed final probe disposal propagates a fence instead of a capability report', async () => {
  const executor = new FakeExecutor({ exitConfirmed: false })
  const s = await setupUnconfirmed(executor)
  try {
    await assert.rejects(s.tools.call('probe_executor', { harnessId: 'kimi-acp', modelId: 'other-model' }, agent),
      (error: unknown) => (error as { code?: string }).code === 'range_unconfirmed')
    assert.equal(executor.starts.length, 1, 'no selection session after unconfirmed catalog close')
    assert.equal((await readdir(join(s.root, 'data', 'profile-probes'))).length, 1)
  } finally {
    await assert.rejects(s.app.close(), /could not confirm worker range exit/)
    assert.equal(s.retained(), true)
    await s.closeFixture()
  }
})

// These synthetic ranges never spawn a process. Observe the retention callback
// without retaining an OS pipe that would deliberately keep the test alive.
async function setupUnconfirmed(executor: DshAcpExecutor) {
  const root = await mkdtemp(join(tmpdir(), 'allmind-probe-unconfirmed-'))
  const dataRoot = join(root, 'data')
  await mkdir(dataRoot)
  const domain = openDomain(join(dataRoot, 'allmind.sqlite'))
  const supervisor = new RunSupervisor(domain, new Workspace({ storeRoot: join(dataRoot, 'artifacts'),
    executionRoot: join(dataRoot, 'execution') }), dataRoot, executor)
  let retained = false
  const app = AllmindApplication.fromServices({
    domain, supervisor, dataRoot, retain: () => { retained = true },
    release: async () => { domain.close() },
  })
  const closeFixture = async () => {
    domain.close()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Refusing to remove a non-temporary directory')
    await rm(root, { recursive: true, force: true })
  }
  return { app, tools: new AgentTools(app), root, retained: () => retained, closeFixture }
}

async function setup(executor: DshAcpExecutor) {
  const root = await mkdtemp(join(tmpdir(), 'allmind-probe-'))
  const app = await AllmindApplication.open(join(root, 'data'), executor)
  const tools = new AgentTools(app)
  const close = async () => {
    await app.close()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Refusing to remove a non-temporary directory')
    await rm(root, { recursive: true, force: true })
  }
  return { app, tools, root, close }
}

test('the catalog probe reports models, the default and reasoning options without a model request', async () => {
  const executor = new FakeExecutor()
  const s = await setup(executor)
  try {
    const report = await s.app.invoke('executor.probe', { harnessId: 'kimi-acp' }, ctx) as ExecutorProbeReport
    assert.equal(report.stages.session.status, 'passed')
    assert.equal(report.stages.liveRequest.status, 'skipped')
    assert.deepEqual(report.models?.map((entry) => entry.modelId), ['default-model', 'other-model', 'session-only-model'])
    assert.deepEqual(report.defaultModel, { modelId: 'default-model', wireValue: 'default-model' })
    assert.deepEqual(report.stages.reasoning.options?.map((option) => option.value), ['low', 'high'])
    assert.equal(report.stages.reasoning.current, 'low')
    assert.equal(report.stages.modelSelection.status, 'passed')
    assert.equal(report.stages.login.status, 'unverified')
    assert.equal(executor.starts.length, 1)
    assert.equal(executor.starts[0]!.model, '')
    assert.equal(executor.starts[0]!.reasoningEffort, undefined)
    assert.equal(executor.sent.length, 0)
    assert.equal(report.nextSteps.length, 0)
  } finally { await s.close() }
})

test('an exact requested model runs a second session and a live request can be verified', async () => {
  const executor = new FakeExecutor()
  const s = await setup(executor)
  try {
    const report = await s.app.invoke('executor.probe',
      { harnessId: 'kimi-acp', modelId: 'other-model', live: true }, ctx) as ExecutorProbeReport
    assert.equal(executor.starts.length, 2)
    assert.equal(executor.starts[1]!.model, 'other-model')
    const selection = report.stages.modelSelection
    assert.equal(selection.status, 'passed')
    assert.deepEqual(selection.selected, { modelId: 'other-model', wireValue: 'other-model' })
    assert.equal(report.stages.liveRequest.status, 'passed')
    assert.equal(report.stages.liveRequest.stopReason, 'end_turn')
    assert.equal(report.stages.liveRequest.replyPreview, 'OK')
    assert.equal(report.stages.login.status, 'verified')
    assert.deepEqual(executor.sent, ['Reply with the single word OK.'])
  } finally { await s.close() }
})

test('an ambiguous requested model stays ambiguous and never starts a second session', async () => {
  const executor = new FakeExecutor({ routeFor: () => minimaxRoute() })
  const s = await setup(executor)
  try {
    const report = await s.app.invoke('executor.probe', { harnessId: 'minimax-acp', modelId: 'X' }, ctx) as ExecutorProbeReport
    assert.equal(report.stages.modelSelection.status, 'ambiguous')
    assert.deepEqual(report.stages.modelSelection.candidates.map((entry) => entry.modelId), ['minimax/X', 'minimax/X#thinking'])
    assert.ok(report.nextSteps.some((step) => /candidate modelIds/.test(step)))
    assert.equal(executor.starts.length, 1)
    assert.equal(executor.sent.length, 0)
  } finally { await s.close() }
})

test('an unadvertised model fails with suggestions and still skips the second session', async () => {
  const executor = new FakeExecutor({ routeFor: () => minimaxRoute() })
  const s = await setup(executor)
  try {
    const report = await s.app.invoke('executor.probe', { harnessId: 'minimax-acp', modelId: 'Unrelate' }, ctx) as ExecutorProbeReport
    assert.equal(report.stages.modelSelection.status, 'failed')
    assert.deepEqual(report.stages.modelSelection.candidates.map((entry) => entry.modelId), ['minimax/Unrelated'])
    assert.equal(executor.starts.length, 1)
  } finally { await s.close() }
})

test('an unadvertised reasoning effort fails the probe without a fallback', async () => {
  const executor = new FakeExecutor({ failEffort: true })
  const s = await setup(executor)
  try {
    const report = await s.app.invoke('executor.probe',
      { harnessId: 'kimi-acp', modelId: 'other-model', reasoningEffort: 'max' }, ctx) as ExecutorProbeReport
    assert.equal(executor.starts.length, 2)
    assert.equal(report.stages.modelSelection.status, 'passed')
    assert.equal(report.stages.reasoning.status, 'failed')
    assert.equal(report.stages.reasoning.requested, 'max')
    assert.match(report.stages.reasoning.detail ?? '', /does not advertise reasoning effort max/)
    assert.ok(report.nextSteps.some((step) => /advertised reasoning effort/.test(step)))
  } finally { await s.close() }
})

test('an authentication failure on start classifies login as required', async () => {
  const executor = new FakeExecutor({ startError: 'error: authentication required; run kimi login' })
  const s = await setup(executor)
  try {
    const report = await s.app.invoke('executor.probe', { harnessId: 'kimi-acp' }, ctx) as ExecutorProbeReport
    assert.equal(executor.starts.length, 1)
    assert.equal(report.stages.session.status, 'failed')
    assert.equal(report.stages.login.status, 'required')
    assert.ok(report.nextSteps.some((step) => /Authenticate/.test(step)))
  } finally { await s.close() }
})

test('a failed live request is reported and login stays unverified', async () => {
  const executor = new FakeExecutor({ liveError: true })
  const s = await setup(executor)
  try {
    const report = await s.app.invoke('executor.probe', { harnessId: 'kimi-acp', live: true }, ctx) as ExecutorProbeReport
    assert.equal(report.stages.liveRequest.status, 'failed')
    assert.match(report.stages.liveRequest.detail ?? '', /unreachable/)
    assert.equal(report.stages.login.status, 'unverified')
    assert.deepEqual(executor.sent, ['Reply with the single word OK.'])
  } finally { await s.close() }
})

test('concurrent probes run serially through the queue instead of failing probe_busy', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
  const executor = new FakeExecutor({ gate })
  const s = await setup(executor)
  try {
    const first = s.app.invoke('executor.probe', { harnessId: 'kimi-acp' }, ctx)
    const second = s.app.invoke('executor.probe', { harnessId: 'kimi-acp' }, ctx)
    // The queue holds the second probe: only the first may reach the executor.
    await waitFor(() => executor.starts.length === 1)
    await sleep(50)
    assert.equal(executor.starts.length, 1)
    release()
    const reports = await Promise.all([first, second]) as ExecutorProbeReport[]
    assert.equal(executor.starts.length, 2)
    assert.ok(reports.every((report) => report.stages.session.status === 'passed'))
  } finally { await s.close() }
})

test('a ninth queued probe is refused with probe_busy', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
  const executor = new FakeExecutor({ gate })
  const s = await setup(executor)
  try {
    const calls = Array.from({ length: 9 }, () =>
      s.app.invoke('executor.probe', { harnessId: 'kimi-acp' }, ctx)
        .then(() => 'ok', (error: unknown) => (error as { code?: string }).code ?? 'other'))
    await sleep(150)
    release()
    const results = await Promise.all(calls)
    assert.deepEqual(results.slice(0, 8), Array(8).fill('ok'))
    assert.equal(results[8], 'probe_busy')
  } finally { await s.close() }
})

test('check_profile probes a disabled profile, reports disabled and caches lastCheck', async () => {
  const executor = new FakeExecutor()
  const s = await setup(executor)
  try {
    const profile = await s.tools.call('create_profile', {
      requestId: 'cp-probe', name: 'Probe Me', harnessId: 'kimi-acp', modelId: 'other-model',
    }, agent) as Profile
    await s.tools.call('update_profile', { profileId: profile.id, expectedVersion: profile.version, disabled: true }, agent)
    const check = await s.tools.call('check_profile', { profileId: profile.id }, agent) as {
      status: string; verifiedLevel: string; report: ExecutorProbeReport }
    assert.equal(check.status, 'disabled')
    assert.equal(check.verifiedLevel, 'model_selection')
    assert.equal(check.report.stages.session.status, 'passed')
    assert.equal(executor.starts.length, 2)
    const got = await s.tools.call('get_profile', { profileId: profile.id }, agent) as {
      lastCheck: { status: string; verifiedLevel: string } | null }
    assert.equal(got.lastCheck?.status, 'disabled')
    const listed = await s.tools.call('list_profiles', {}, agent) as { items: Array<{ id: string; lastCheck: { status: string } | null }> }
    assert.equal(listed.items.find((item) => item.id === profile.id)?.lastCheck?.status, 'disabled')
  } finally { await s.close() }
})

test('check_profile reaches model_selection on the session default when no model is configured', async () => {
  const executor = new FakeExecutor()
  const s = await setup(executor)
  try {
    const profile = await s.tools.call('create_profile', {
      requestId: 'cp-default', name: 'Default Model', harnessId: 'kimi-acp', modelId: '',
    }, agent) as Profile
    const check = await s.tools.call('check_profile', { profileId: profile.id }, agent) as {
      status: string; verifiedLevel: string }
    assert.equal(check.status, 'ready')
    assert.equal(check.verifiedLevel, 'model_selection')
    assert.equal(executor.starts.length, 1)
  } finally { await s.close() }
})

test('list_executors reports every harness and survives executors without inspection support', async () => {
  const executor = new FakeExecutor()
  const s = await setup(executor)
  try {
    const all = await s.tools.call('list_executors', {}, agent) as {
      items: Array<{ harnessId: string; name: string; versionArgs: string[]; program: { status: string }; launch: { status: string } }> }
    assert.ok(all.items.length >= 10)
    assert.ok(all.items.every((item) => item.program.status === 'skipped' && item.launch.status === 'skipped'))
    const grok = all.items.find((item) => item.harnessId === 'grok-acp')
    assert.deepEqual(grok?.versionArgs, ['--no-auto-update', '--version'])
    const one = await s.tools.call('list_executors', { harnessId: 'minimax-acp' }, agent) as { items: Array<{ harnessId: string }> }
    assert.equal(one.items.length, 1)
    assert.equal(one.items[0]!.harnessId, 'minimax-acp')
    const unknown = await s.app.invoke('executor.list', { harnessId: 'no-such-harness' }, ctx)
      .then(() => null, (error: unknown) => error as { code?: string; status?: number })
    assert.equal(unknown?.code, 'invalid_input')
    assert.equal(unknown?.status, 400)
  } finally { await s.close() }
})
