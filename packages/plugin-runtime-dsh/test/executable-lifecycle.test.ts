import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { LocalHarnessRuntime, RangeExitUnconfirmedError, type RunSpec } from '../src/index.ts'

const PROBE_PREFIX = 'allmind-exec-probe-'

async function removeMockDirectories(paths: string[]): Promise<void> {
  for (const path of paths) {
    if (!resolve(path).startsWith(resolve(tmpdir()) + sep) || !basename(path).startsWith(PROBE_PREFIX)) {
      throw new Error('Unexpected mock probe directory')
    }
    await rm(path, { recursive: true, force: true })
  }
}

async function assertRemoved(paths: string[]): Promise<void> {
  for (const path of paths) await assert.rejects(stat(path), { code: 'ENOENT' })
}

type WaitStep = 'true' | 'false' | 'throw'

function scripted(options: {
  waits: WaitStep[]
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  stdout?: string
  rejectDone?: boolean
  terminate?: 'ok' | 'throw'
}): { install: (runtime: LocalHarnessRuntime) => void; observed: () => number; terminated: () => boolean; directories: string[] } {
  let observed = 0
  let terminated = false
  const directories: string[] = []
  const install = (runtime: LocalHarnessRuntime): void => {
    Object.assign(runtime, {
      host: {
        async start(): Promise<void> {},
        async dispose(): Promise<void> {},
        spawn(spec: { cwd: string }) {
          directories.push(spec.cwd)
          return {
            stdout: Readable.from([options.stdout ?? 'fixture-version 1.2.3\n']),
            collected: { stderr: { readFrom: () => ({ text: '' }) } },
            done: (() => {
              const done = options.rejectDone
                ? Promise.reject(new Error('version outcome unavailable'))
                : Promise.resolve({ exitCode: options.exitCode === undefined ? 0 : options.exitCode, signal: options.signal === undefined ? null : options.signal })
              // The launch check attaches only after waitForExit; keep this rejection handled.
              void done.catch(() => {})
              return done
            })(),
            terminate() {
              terminated = true
              if (options.terminate === 'throw') throw new Error('controlled terminate failed')
            },
            async waitForExit(): Promise<boolean> {
              const step = options.waits[observed]
              observed += 1
              if (step === 'throw') throw new Error('controlled exit observer unavailable')
              return step !== 'false'
            },
          }
        },
      },
    })
  }
  return { install, observed: () => observed, terminated: () => terminated, directories }
}

async function inspect(runtime: LocalHarnessRuntime) {
  return runtime.inspectExecutable('codex-cli', { command: [process.execPath] })
}

function laterSpec(): RunSpec {
  const root = tmpdir()
  return { cwd: root, dshHome: root, provider: '', model: '', harnessId: 'codex-cli', command: [process.execPath] }
}

async function assertFenced(runtime: LocalHarnessRuntime, spawns: { observed: () => number }): Promise<void> {
  const seen = spawns.observed()
  assert.equal(runtime.executionPolicySupport({
    harnessId: 'codex-cli', accessMode: 'workspace-write', attendance: 'bounded-unattended',
  }).supported, false)
  await assert.rejects(runtime.start(laterSpec()), RangeExitUnconfirmedError)
  await assert.rejects(inspect(runtime), RangeExitUnconfirmedError)
  assert.equal(spawns.observed(), seen)
}

test('version launch keeps an unconfirmed exit fenced and on disk', async () => {
  const cases = [
    scripted({ waits: ['false', 'throw'] }),
    scripted({ waits: ['false'], terminate: 'throw' }),
    scripted({ waits: ['false', 'false'] }),
  ]
  try {
    for (const [index, scenario] of cases.entries()) {
      const child = new LocalHarnessRuntime({ bindProcessExit: false })
      scenario.install(child)
      await assert.rejects(inspect(child), (error: unknown) => {
        assert.ok(error instanceof RangeExitUnconfirmedError, index === 0 ? 'observer reject' : index === 1 ? 'terminate throw' : 'exit false')
        if (index === 0) assert.match((error.cause as Error).message, /observer unavailable/)
        if (index === 1) assert.match((error.cause as Error).message, /terminate failed/)
        if (index === 2) assert.equal(error.cause, undefined)
        return true
      })
      const kept = scenario.directories
      assert.equal(kept.length, 1, 'probe directory must survive an unconfirmed exit')
      assert.equal((await stat(kept[0]!)).isDirectory(), true)
      if (index !== 1) assert.equal(scenario.terminated(), true)
      if (index === 1) assert.equal(scenario.observed(), 1)
      else assert.equal(scenario.observed(), 2)
      await assertFenced(child, scenario)
      await child.closeAll().catch(() => {})
    }
  } finally {
    await removeMockDirectories(cases.flatMap(scenario => scenario.directories))
  }
})

test('confirmed version exit is passed only for a zero status', async () => {
  const cases: ReturnType<typeof scripted>[] = []
  try {
    const clean = scripted({ waits: ['true'], exitCode: 0, signal: null, stdout: 'fixture-version 1.2.3\n' })
    cases.push(clean)
    const cleanRuntime = new LocalHarnessRuntime({ bindProcessExit: false })
    clean.install(cleanRuntime)
    const passed = await inspect(cleanRuntime)
    assert.equal(passed.launch.status, 'passed')
    assert.equal(passed.launch.version, '1.2.3')
    assert.equal(passed.launch.exitCode, 0)
    assert.equal(passed.launch.detail, null)
    await assertRemoved(clean.directories)
    assert.equal(cleanRuntime.executionPolicySupport({
      harnessId: 'codex-cli', accessMode: 'workspace-write', attendance: 'bounded-unattended',
    }).supported, true)

    const nonzero = scripted({ waits: ['true'], exitCode: 17, signal: null })
    cases.push(nonzero)
    const nonzeroRuntime = new LocalHarnessRuntime({ bindProcessExit: false })
    nonzero.install(nonzeroRuntime)
    const failed = await inspect(nonzeroRuntime)
    assert.equal(failed.launch.status, 'failed')
    assert.equal(failed.launch.exitCode, 17)
    assert.equal(failed.launch.version, '1.2.3')
    assert.match(failed.launch.detail ?? '', /exited 17/)
    assert.equal(nonzeroRuntime.executionPolicySupport({
      harnessId: 'codex-cli', accessMode: 'workspace-write',
    }).supported, true)

    const signaled = scripted({ waits: ['true'], exitCode: null, signal: 'SIGTERM' })
    cases.push(signaled)
    const signalRuntime = new LocalHarnessRuntime({ bindProcessExit: false })
    signaled.install(signalRuntime)
    const signalLaunch = await inspect(signalRuntime)
    assert.equal(signalLaunch.launch.status, 'failed')
    assert.equal(signalLaunch.launch.exitCode, null)
    assert.match(signalLaunch.launch.detail ?? '', /SIGTERM/)

    const missing = scripted({ waits: ['true'], rejectDone: true })
    cases.push(missing)
    const missingRuntime = new LocalHarnessRuntime({ bindProcessExit: false })
    missing.install(missingRuntime)
    const missingLaunch = await inspect(missingRuntime)
    assert.equal(missingLaunch.launch.status, 'failed')
    assert.equal(missingLaunch.launch.exitCode, null)
    assert.equal(missingLaunch.launch.version, '1.2.3')
    assert.match(missingLaunch.launch.detail ?? '', /outcome is unavailable/)
    await assertRemoved(cases.flatMap(scenario => scenario.directories))
    for (const runtime of [cleanRuntime, nonzeroRuntime, signalRuntime, missingRuntime]) {
      await runtime.closeAll().catch(() => {})
    }
  } finally {
    await removeMockDirectories(cases.flatMap(scenario => scenario.directories))
  }
})
