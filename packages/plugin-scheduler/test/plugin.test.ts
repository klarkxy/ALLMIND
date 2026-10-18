import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { DomainService } from '@allmind/plugin-domain'
import type { DshAcpExecutor, RunHandle, RunSpec } from '@allmind/plugin-runtime-dsh'
import type { AllmindHarnessDsh } from '@allmind/plugin-runtime-dsh/plugin'
import { Workspace } from '@allmind/plugin-workspace'
import { MemoryReservationBackend } from '../../plugin-workspace/src/ledger.ts'
import AllmindScheduler from '../src/plugin.ts'
import { RunSupervisor } from '../src/supervisor.ts'

/** No queued issues; exercise Cordis injection without a model or database. */
const domain = {
  getSchedulerSettings: () => ({ globalMaxActive: 4 }),
  claimNextReadyIssue: () => null,
  storageReservationBackend: () => new MemoryReservationBackend(),
  getStoragePolicy: () => null,
  storagePolicyDigest: () => '0'.repeat(64),
  setStorageAdmissions: () => {},
  setExecutionPolicySupport: () => {},
  getSchedulerSnapshot: () => ({ decisions: [] }),
} as unknown as DomainService

function probeHandle(spec: RunSpec): RunHandle {
  return {
    runId: 'probe-run', sessionId: 'probe-session', state: 'ready', deliveryStatus: 'none',
    route: {
      provider: spec.provider, model: spec.model, modelOptionValue: JSON.stringify([spec.provider, spec.model]),
      configOptions: [{
        id: 'reasoning_effort', name: 'Reasoning', type: 'select', currentValue: '',
        options: [{ value: 'high', name: 'High' }],
      }],
    },
    processFacts: undefined,
    events: (async function* () {})(),
    async send() { throw new Error(`Probe sent a prompt to ${spec.model}`) },
    async answerPermission() { throw new Error('Probe requested a permission') },
    async cancel() {},
    async close() {},
    done: Promise.resolve({ state: 'closed', deliveryStatus: 'none', exitCode: 0, signal: null, rangeExited: true }),
  }
}

test('the scheduler runs on the injected workspace and the injected harness executor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allmind-scheduler-plugin-'))
  const workspace = new Workspace({ storeRoot: join(root, 'artifacts') })
  const started: string[] = []
  const executor: DshAcpExecutor = {
    async start(spec) { started.push(spec.model); return probeHandle(spec) },
    async closeAll() {},
  }
  const ctx = new Context()
  try {
    ctx.provide('allmind.domain', domain)
    ctx.provide('allmind.workspace', workspace)
    ctx.provide('allmind.harness.dsh', { executor } as AllmindHarnessDsh)
    await ctx.plugin(AllmindScheduler, { dataRoot: root })

    const scheduler = ctx.get('allmind.scheduler')
    assert.ok(scheduler instanceof RunSupervisor, 'allmind.scheduler must be a RunSupervisor')
    // The project target lock is held in memory, so a second Workspace over the
    // same store root would silently stop excluding this one.
    assert.equal(scheduler.workspace, workspace, 'the scheduler must run on the injected workspace')

    const options = await scheduler.probeProfileCapabilities('p', 'm')
    assert.deepEqual(options.reasoningOptions, [{ value: 'high', name: 'High' }])
    assert.deepEqual(started, ['m'], 'the scheduler must drive the injected harness executor')
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('the scheduler stays pending until every injected service is provided', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allmind-scheduler-pending-'))
  const ctx = new Context()
  try {
    ctx.provide('allmind.domain', domain)
    ctx.provide('allmind.harness.dsh', {
      executor: { async start() { throw new Error('unused') }, async closeAll() {} },
    } as AllmindHarnessDsh)
    const loading = ctx.plugin(AllmindScheduler, { dataRoot: root })
    await new Promise((done) => setTimeout(done, 50))
    // Claiming Issues before the workspace exists would bypass the target lock.
    assert.equal(ctx.get('allmind.scheduler'), undefined, 'no scheduler without allmind.workspace')

    ctx.provide('allmind.workspace', new Workspace({ storeRoot: join(root, 'artifacts') }))
    await loading
    assert.ok(ctx.get('allmind.scheduler') instanceof RunSupervisor)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('HTTP composition can bind worker access before queued-work admission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allmind-scheduler-start-order-'))
  const ctx = new Context()
  let claims = 0
  try {
    ctx.provide('allmind.domain', { ...domain, claimNextReadyIssue: () => { claims++; return null } } as unknown as DomainService)
    ctx.provide('allmind.workspace', new Workspace({ storeRoot: join(root, 'artifacts') }))
    ctx.provide('allmind.harness.dsh', { executor: { async start() { throw new Error('unused') }, async closeAll() {} } } as AllmindHarnessDsh)
    await ctx.plugin(AllmindScheduler, { dataRoot: root, autoStart: false, tickIntervalMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(claims, 0, 'initializing the scheduler must not claim queued tickets before HTTP binds access')
    const scheduler = ctx.get('allmind.scheduler')!
    scheduler.setWorkerReadAccess(() => ({ baseUrl: 'http://127.0.0.1:47831', token: 'fixture', revoke() {} }))
    scheduler.start()
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.ok(claims > 0)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
