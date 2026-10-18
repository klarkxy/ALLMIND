import assert from 'node:assert/strict'
import { test } from 'node:test'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { HARNESSES, getHarness } from '@allmind/contracts'
import { LocalHarnessRuntime, SubprocessHost, type RunSpec } from '../src/index.ts'
import { resolveCliCommand } from '../src/cli/command.ts'
import { confirmTerminatedAfterPrompt } from '../src/cli/run.ts'
import { readRootEvidence } from '../src/cli/root-evidence.ts'
import { makeWorkspace, sinkEvents, assistantText } from './helpers.ts'

const fixture = fileURLToPath(new URL('./fixtures/cli-agent.mjs', import.meta.url))
const command = [process.execPath, fixture]
const opts = { bindProcessExit: false, startupTimeoutMs: 3000, promptTimeoutMs: 3000, closeTimeoutMs: 300,
  disposeEofGraceMs: 100, disposeTimeoutMs: 3000 }
async function runFixture(harnessId: string, behavior: string, fn: (runtime: LocalHarnessRuntime, spec: RunSpec) => Promise<void>, extra: Partial<RunSpec> = {}) {
  const workspace = await makeWorkspace('allmind-cli-')
  const runtime = new LocalHarnessRuntime(opts)
  try {
    await fn(runtime, { ...workspace, harnessId, command, provider: getHarness(harnessId)!.agent, model: '',
      permissionMode: 'allow-once', sandbox: { boundaryMode: 'trusted-host', workspaceRoot: dirname(workspace.cwd) },
      env: { CLI_FIXTURE_FAMILY: getHarness(harnessId)!.protocol, CLI_FIXTURE_AGENT: getHarness(harnessId)!.agent, CLI_FIXTURE_BEHAVIOR: behavior }, ...extra })
  } finally { await runtime.closeAll(); await workspace.cleanup() }
}

for (const harness of HARNESSES.filter(h => h.protocol !== 'dsh')) {
  test(`${harness.id}: dispatch and continuation use one native identity`, async () => {
    await runFixture(harness.id, 'success', async (runtime, spec) => {
      const capture = join(dirname(spec.cwd), 'capture.json')
      spec.env!.CLI_FIXTURE_CAPTURE = capture
      process.env.CLI_FIXTURE_SECRET = 'should-not-inherit'
      process.env.DSH_HOME = 'should-not-inherit'
      let handle
      try { handle = await runtime.start(spec); await handle.send('first'); await handle.send('第二次') }
      finally { delete process.env.CLI_FIXTURE_SECRET; delete process.env.DSH_HOME }
      const events = sinkEvents(handle!)
      assert.equal(handle!.sessionId, harness.protocol === 'acp' ? 'session-1' : harness.protocol === 'codex' ? 'thread-1' : 'conversation-1')
      if (harness.protocol !== 'acp') assert.equal(handle!.processFacts?.sandbox.boundaryMode, 'trusted-host')
      await handle!.close()
      const outcome = await handle!.done
      assert.equal(outcome.state, 'closed')
      assert.equal(outcome.rangeExited, true)
      assert.equal(outcome.error, undefined)
      assert.equal(outcome.stopReason, 'end_turn')
      if (outcome.terminatedAfterPrompt) {
        assert.equal(harness.protocol, 'acp')
        assert.equal(outcome.exitCode, process.platform === 'win32' ? 1 : null)
        if (process.platform === 'win32') assert.equal(outcome.signal, null)
        else assert.ok(outcome.signal === 'SIGTERM' || outcome.signal === 'SIGKILL')
      } else {
        assert.equal(outcome.exitCode, 0)
        assert.equal(outcome.signal, null)
      }
      assert.equal(outcome.deliveryStatus, 'pending_acceptance')
      await events.waitFor(e => e.type === 'process_exit')
      assert.equal(events.items.filter(e => e.type === 'process_exit').length, harness.protocol === 'acp' ? 1 : 2)
      assert.match(assistantText(events.items), /first/)
      const captured = JSON.parse(await readFile(capture, 'utf8'))
      assert.equal(captured.env.DSH_HOME, undefined)
      assert.equal(captured.env.DSH_SUBPROCESS_CONTROL, undefined)
      assert.equal(captured.env.CLI_FIXTURE_SECRET, undefined)
      assert.equal(captured.env.USERPROFILE ?? captured.env.HOME, process.env.USERPROFILE ?? process.env.HOME ?? homedir())
      assert.ok(captured.env.TEMP.includes('cli-tmp'))
      if (harness.protocol === 'codex') { assert.ok(captured.argv.includes('resume')); assert.ok(captured.argv.includes('--approve-for-me')) }
      if (harness.protocol === 'agy') assert.ok(captured.argv.includes('--conversation'))
    })
  })
}
test('CLI policies and missing executable are per-run refusals', async () => {
  const runtime = new LocalHarnessRuntime(opts)
  for (const policy of [ { harnessId: 'unknown', accessMode: 'workspace-write', requireFull: false },
    { harnessId: 'codex-cli', accessMode: 'workspace-write', requireFull: true },
    { harnessId: 'codex-cli', accessMode: 'read-only', requireFull: true },
    { harnessId: 'antigravity-cli', accessMode: 'workspace-write', requireFull: false, attendance: 'manual' },
    { harnessId: 'codex-cli', accessMode: 'workspace-write', requireFull: false, attendance: 'manual' } ] as const) {
    assert.equal(runtime.executionPolicySupport(policy).supported, false)
  }
  // Read-only is a rule-level guard: the CLI still runs trusted-host.
  assert.equal(runtime.executionPolicySupport({ harnessId: 'kimi-acp', accessMode: 'read-only', requireFull: false }).supported, true)
  assert.equal(runtime.executionPolicySupport({ accessMode: 'read-only', requireFull: false }).supported, true)
  await runtime.closeAll()
  await runFixture('kimi-acp', 'success', async (runtime, spec) => {
    await assert.rejects(runtime.start({ ...spec, command: ['allmind-no-such-cli-123456'] }), /unavailable/)
    const { command: _fixtureCommand, ...readiness } = spec
    assert.equal((await runtime.checkReadiness({ ...readiness, harnessConfig: { command: ['allmind-no-such-cli-123456'] } })).ready, false)
    const handle = await runtime.start(spec)
    await handle.send('still works'); await handle.close()
    await assert.rejects(runtime.start({ ...spec, sandbox: { boundaryMode: 'native-tools' } }), /trusted-host/)
  })
})
test('model selection precedes refreshed effort and maps ZCode / MiniMax wire values', async () => {
  for (const id of ['kimi-acp', 'zcode-acp', 'minimax-acp']) await runFixture(id, 'success', async (runtime, spec) => {
    spec.model = id === 'kimi-acp' ? 'selected-model' : 'provider/selected-model'
    spec.reasoningEffort = 'high'
    const handle = await runtime.start(spec)
    assert.equal(handle.route?.model, spec.model)
    assert.equal(handle.route?.reasoningEffort, 'high')
    assert.ok(handle.route?.configOptions.some(o => o.id === 'reasoning_effort'))
    await handle.send('routed'); await handle.close()
  })
})
test('Grok custom model RPC falls back only for method-not-found', async () => {
  await runFixture('grok-acp', 'grok-fallback', async (runtime, spec) => {
    const handle = await runtime.start({ ...spec, model: 'grok-model', reasoningEffort: 'high' })
    assert.equal(handle.route?.model, 'grok-model'); await handle.send('grok'); await handle.close()
  })
  await runFixture('grok-acp', 'success', async (runtime, spec) => {
    await assert.rejects(runtime.start({ ...spec, reasoningEffort: 'high' }), /requires a model/)
  })
})
test('MiniMax URI-encoded models and variants preserve the human route slug', async () => {
  await runFixture('minimax-acp', 'success', async (runtime, spec) => {
    const handle = await runtime.start({ ...spec, model: 'provider/a/b#variant+1', reasoningEffort: 'high' })
    assert.equal(handle.route?.model, 'provider/a/b#variant+1')
    assert.equal(handle.route?.modelOptionValue, 'm:provider:a%2Fb:v:variant%2B1')
    await handle.send('encoded'); await handle.close()
  })
})
test('Cursor composite CLI IDs map base, refreshed effort, toggles and reordered labels', async () => {
  for (const model of ['cursor-grok-4.6-high-fast', 'claude-4.6-opus-high-thinking']) {
    await runFixture('cursor-acp', 'success', async (runtime, spec) => {
      const handle = await runtime.start({ ...spec, command: [...command, 'acp'], model })
      const current = (id: string) => handle.route?.configOptions.find(o => o.id === id)?.currentValue
      assert.equal(handle.route?.model, model)
      assert.equal(current('reasoning_effort'), 'high')
      assert.equal(current('fast'), model.startsWith('cursor') ? 'true' : 'false')
      assert.equal(current('thinking'), model.startsWith('claude') ? 'true' : 'false')
      if (model.startsWith('claude')) { assert.equal(current('context'), '1m'); assert.equal(handle.route?.modelOptionValue, 'claude-opus-4-6') }
      await handle.send('composite first'); await handle.send('composite second'); await handle.close()
      const outcome = await handle.done
      assert.equal(outcome.rangeExited, true); assert.equal(outcome.deliveryStatus, 'pending_acceptance')
    })
  }
  await runFixture('cursor-acp', 'success', async (runtime, spec) => {
    const handle = await runtime.start({ ...spec, command: [...command, 'acp'], model: 'cursor-grok-4.6-high-fast', reasoningEffort: 'low' })
    assert.equal(handle.route?.reasoningEffort, 'low'); await handle.close()
    await assert.rejects(runtime.start({ ...spec, command: [...command, 'acp'], model: 'made-up-composite' }), /does not advertise CLI model/)
    await assert.rejects(runtime.start({ ...spec, command: [...command, 'acp'], model: 'cursor-grok-4.6-max-fast' }), /unsupported effort=max/)
  })
})
test('Codex recoverable errors retain a diagnostic and permit terminal success', async () => {
  await runFixture('codex-cli', 'retry', async (runtime, spec) => {
    const handle = await runtime.start(spec), events = sinkEvents(handle)
    assert.equal((await handle.send('retry')).stopReason, 'end_turn')
    await handle.close()
    assert.equal((await handle.done).deliveryStatus, 'pending_acceptance')
    await events.waitFor(e => e.type === 'log' && /temporarily unavailable/.test(e.text))
  })
})
test('explicit unsupported model / effort / ask mode and auth fail clearly', async () => {
  for (const extra of [{ model: 'not-advertised' }, { reasoningEffort: 'high' }]) await runFixture('kimi-acp', 'success', async (runtime, spec) => {
    await assert.rejects(runtime.start({ ...spec, ...extra }), /does not advertise/)
  })
  await runFixture('kimi-acp', 'no-mode', async (runtime, spec) => { await assert.rejects(runtime.start(spec), /approval-mode/) })
  await runFixture('kimi-acp', 'auth', async (runtime, spec) => { await assert.rejects(runtime.start(spec), /Authentication/) })
})
test('ACP early process failure is an ordinary error with confirmed cleanup', async () => {
  await runFixture('kimi-acp', 'early-exit', async (runtime, spec) => {
    await assert.rejects(runtime.start(spec), error => error instanceof Error
      && /exited during ACP startup|ACP connection closed/.test(error.message)
      && !('code' in error && error.code === 'range_exit_unconfirmed'))
    const healthy = await runtime.start({ ...spec, env: { ...spec.env, CLI_FIXTURE_BEHAVIOR: 'success' } })
    await healthy.send('healthy'); await healthy.close()
  })
})
test('manual permissions defer and only accept meaningful one-time options', async () => {
  await runFixture('kimi-acp', 'permission', async (runtime, spec) => {
    const handle = await runtime.start({ ...spec, permissionMode: 'defer' })
    const events = sinkEvents(handle)
    const send = handle.send('edit')
    const permission = await events.waitFor(e => e.type === 'permission')
    assert.equal(permission.type, 'permission')
    if (permission.type !== 'permission') return
    assert.equal(permission.title, 'Write file')
    assert.deepEqual(permission.options.map(o => o.kind), ['allow_once', 'reject_once'])
    await assert.rejects(handle.answerPermission(permission.requestId, { optionId: 'always' }), /one-time/)
    await handle.answerPermission(permission.requestId, { optionId: 'once' })
    assert.equal((await send).stopReason, 'end_turn')
    await handle.close()
  })
})
for (const family of ['codex-cli', 'antigravity-cli']) for (const behavior of ['nonzero', 'missing-result', 'malformed', 'truncated', 'error', 'oversize']) {
  test(`${family}: ${behavior} never produces delivery`, async () => {
    await runFixture(family, behavior, async (runtime, spec) => {
      const handle = await runtime.start(spec)
      await assert.rejects(handle.send('failed'))
      const outcome = await handle.done
      assert.equal(outcome.deliveryStatus, 'none'); assert.equal(outcome.state, 'failed'); assert.equal(outcome.rangeExited, true)
    })
  })
}
test('streams refuse continuation without resume identity', async () => {
  await runFixture('codex-cli', 'no-id', async (runtime, spec) => {
    const handle = await runtime.start(spec); await handle.send('first')
    await assert.rejects(handle.send('second'), /resume identity/); await handle.close()
  })
})
test('successful CLI root plus managed wrapper teardown stays distinct from root failure', () => {
  const wrapper = { exitCode: 1, signal: null as const }
  const root = { outcome: { exitCode: 0, signal: null as const } }
  assert.equal(confirmTerminatedAfterPrompt(true, wrapper, root, undefined, 'win32'), true)
  assert.equal(confirmTerminatedAfterPrompt(true, { exitCode: null, signal: 'SIGTERM' }, root, undefined, 'linux'), true)
  assert.equal(confirmTerminatedAfterPrompt(true, wrapper, { outcome: { exitCode: 7, signal: null } }, undefined, 'win32'), false)
  assert.equal(confirmTerminatedAfterPrompt(true, wrapper, { outcome: { exitCode: 1, signal: null } }, undefined, 'win32'), false)
  assert.equal(confirmTerminatedAfterPrompt(true, wrapper, { outcome: { exitCode: 0, signal: 'SIGTERM' } }, undefined, 'win32'), false)
  assert.equal(confirmTerminatedAfterPrompt(true, wrapper, { spawnFailure: 'spawn failed' }, undefined, 'win32'), false)
  assert.equal(confirmTerminatedAfterPrompt(true, wrapper, {}, undefined, 'win32'), true)
  assert.equal(confirmTerminatedAfterPrompt(true, undefined, root, undefined, 'win32'), false)
  assert.equal(confirmTerminatedAfterPrompt(true, wrapper, root, 'CLI root exited unsuccessfully (1)', 'win32'), false)
  assert.equal(confirmTerminatedAfterPrompt(false, wrapper, root, undefined, 'win32'), false)
  assert.equal(confirmTerminatedAfterPrompt(true, wrapper, undefined, undefined, 'win32'), true)
})
test('ACP intentional teardown after success is distinct from natural nonzero exit', async () => {
  await runFixture('kimi-acp', 'ignore-eof', async (runtime, spec) => {
    const handle = await runtime.start(spec); await handle.send('complete'); await handle.close()
    const outcome = await handle.done
    assert.equal(outcome.terminatedAfterPrompt, true)
    assert.equal(outcome.deliveryStatus, 'pending_acceptance'); assert.equal(outcome.rangeExited, true)
  })
  await runFixture('kimi-acp', 'natural-nonzero', async (runtime, spec) => {
    const handle = await runtime.start(spec); await handle.send('complete')
    await new Promise(resolve => setTimeout(resolve, 150)); await handle.close()
    const outcome = await handle.done
    assert.equal(outcome.exitCode, 7); assert.equal(outcome.terminatedAfterPrompt, undefined)
    assert.equal(outcome.deliveryStatus, 'none'); assert.equal(outcome.rangeExited, true)
  })
  await runFixture('kimi-acp', 'nonzero-descendant', async (runtime, spec) => {
    const handle = await runtime.start(spec); await handle.send('complete')
    await new Promise(resolve => setTimeout(resolve, 150)); await handle.close()
    const outcome = await handle.done
    assert.equal(outcome.exitCode, 7); assert.equal(outcome.terminatedAfterPrompt, undefined)
    assert.equal(outcome.deliveryStatus, 'none'); assert.equal(outcome.rangeExited, true)
  })
  await runFixture('kimi-acp', 'one-descendant', async (runtime, spec) => {
    const handle = await runtime.start(spec); await handle.send('complete')
    await new Promise(resolve => setTimeout(resolve, 100)); await handle.close()
    const outcome = await handle.done
    assert.equal(outcome.terminatedAfterPrompt, undefined)
    assert.equal(outcome.deliveryStatus, 'none'); assert.equal(outcome.rangeExited, true)
    assert.match(outcome.error!, /root exited unsuccessfully \(1\)/)
  })
  await runFixture('kimi-acp', 'zero-descendant', async (runtime, spec) => {
    const handle = await runtime.start(spec); await handle.send('complete')
    await new Promise(resolve => setTimeout(resolve, 100)); await handle.close()
    const outcome = await handle.done
    assert.equal(outcome.deliveryStatus, 'pending_acceptance'); assert.equal(outcome.rangeExited, true)
  })
})
test('unconfirmed startup disposal permanently fences starts, probes and shutdown', async () => {
  const workspace = await makeWorkspace('allmind-unconfirmed-cli-')
  const runtime = new LocalHarnessRuntime({ ...opts, startupTimeoutMs: 100, disposeEofGraceMs: 10, disposeTimeoutMs: 100 })
  const spec: RunSpec = { ...workspace, harnessId: 'kimi-acp', command, provider: 'kimi', model: '', permissionMode: 'allow-once',
    sandbox: { boundaryMode: 'trusted-host' }, env: { CLI_FIXTURE_FAMILY: 'acp', CLI_FIXTURE_BEHAVIOR: 'startup-hang' } }
  const originalSpawn = SubprocessHost.prototype.spawn
  let restoreChild: (() => void) | undefined
  SubprocessHost.prototype.spawn = function (spawnSpec) {
    const child = originalSpawn.call(this, spawnSpec), originalWait = child.waitForExit.bind(child)
    child.waitForExit = async () => false
    restoreChild = () => { child.waitForExit = originalWait }
    return child
  }
  try {
    await assert.rejects(runtime.start(spec), error => error instanceof Error && 'code' in error && error.code === 'range_exit_unconfirmed')
    restoreChild?.(); SubprocessHost.prototype.spawn = originalSpawn
    await assert.rejects(runtime.start(spec), /restart the runtime/)
    await assert.rejects(runtime.checkReadiness(spec), /restart the runtime/)
    assert.equal(runtime.executionPolicySupport({ harnessId: 'kimi-acp', accessMode: 'workspace-write', requireFull: false }).supported, false)
    await assert.rejects(runtime.closeAll(), /Local harness shutdown failed/)
    await assert.rejects(runtime.start(spec), /restart the runtime/)
    await assert.rejects(runtime.closeAll(), /Local harness shutdown failed/)
  } finally {
    restoreChild?.(); SubprocessHost.prototype.spawn = originalSpawn
    await runtime.closeAll().catch(() => {}); await workspace.cleanup()
  }
})
test('unconfirmed close outcome also permanently fences the mixed runtime', async () => {
  const workspace = await makeWorkspace('allmind-unconfirmed-close-')
  const runtime = new LocalHarnessRuntime({ ...opts, disposeEofGraceMs: 10, disposeTimeoutMs: 100 })
  const originalSpawn = SubprocessHost.prototype.spawn
  let restoreChild: (() => void) | undefined
  SubprocessHost.prototype.spawn = function (spawnSpec) {
    const child = originalSpawn.call(this, spawnSpec), originalWait = child.waitForExit.bind(child)
    child.waitForExit = async () => false
    restoreChild = () => { child.waitForExit = originalWait }
    return child
  }
  const spec: RunSpec = { ...workspace, harnessId: 'kimi-acp', command, provider: 'kimi', model: '', permissionMode: 'allow-once',
    sandbox: { boundaryMode: 'trusted-host' }, env: { CLI_FIXTURE_FAMILY: 'acp' } }
  try {
    const handle = await runtime.start(spec); await handle.send('success')
    await assert.rejects(handle.close(), /unconfirmed/)
    assert.equal((await handle.done).rangeExited, false)
    restoreChild?.(); SubprocessHost.prototype.spawn = originalSpawn
    await assert.rejects(runtime.start(spec), /restart the runtime/)
    await assert.rejects(runtime.checkReadiness(spec), /restart the runtime/)
    await assert.rejects(runtime.closeAll(), /Local harness shutdown failed/)
  } finally {
    restoreChild?.(); SubprocessHost.prototype.spawn = originalSpawn
    await runtime.closeAll().catch(() => {}); await workspace.cleanup()
  }
})
test('private root evidence rejects missing, malformed and oversized records', async () => {
  for (const content of ['', '{bad}\n', 'x'.repeat(16 * 1024 + 1), '{"type":"started","pid":1}\n{"type":"root_exit","exitCode":0,"signal":null}\n{bad}\n']) {
    const pipe = new PassThrough(), evidence = readRootEvidence(pipe)
    pipe.end(content)
    await assert.rejects(evidence.drained)
  }
  const pipe = new PassThrough(), evidence = readRootEvidence(pipe)
  pipe.end('{"type":"started","pid":1}\n{"type":"root_exit","exitCode":1,"signal":null}\n')
  await evidence.started; await evidence.drained
  assert.deepEqual(evidence.outcome, { exitCode: 1, signal: null })
})
test('invalid root protocol with confirmed process cleanup does not fence later Runs', async () => {
  await runFixture('kimi-acp', 'success', async (runtime, spec) => {
    const originalSpawn = SubprocessHost.prototype.spawn
    SubprocessHost.prototype.spawn = function (spawnSpec) {
      const child = originalSpawn.call(this, spawnSpec), invalid = new PassThrough()
      const wrapped = Object.create(child)
      Object.defineProperty(wrapped, 'control', { value: invalid })
      invalid.end('{bad}\n')
      return wrapped
    }
    try {
      await assert.rejects(runtime.start(spec), error => error instanceof Error
        && !('code' in error && error.code === 'range_exit_unconfirmed'))
    } finally { SubprocessHost.prototype.spawn = originalSpawn }
    const healthy = await runtime.start(spec); await healthy.send('healthy'); await healthy.close()
    assert.equal((await healthy.done).deliveryStatus, 'pending_acceptance')
  })
})
test('cancel and prompt/startup deadlines terminate managed ranges', async () => {
  for (const id of ['kimi-acp', 'codex-cli']) await runFixture(id, 'hang', async (runtime, spec) => {
    const handle = await runtime.start(spec)
    const send = handle.send('wait').catch(error => error)
    await new Promise(resolve => setTimeout(resolve, 100)); await handle.cancel(); await send
    const outcome = await handle.done
    assert.equal(outcome.deliveryStatus, 'none'); assert.equal(outcome.rangeExited, true)
  })
  await runFixture('codex-cli', 'hang', async (runtime, spec) => {
    const handle = await runtime.start(spec); await assert.rejects(handle.send('wait'), /timed out/)
    assert.equal((await handle.done).rangeExited, true)
  })
  await runFixture('kimi-acp', 'startup-hang', async (runtime, spec) => { await assert.rejects(runtime.start(spec), /timed out/) })
})
test('stream manual mode is refused, capability probe does not spawn', async () => {
  for (const id of ['antigravity-cli', 'codex-cli']) await runFixture(id, 'success', async (runtime, spec) => {
    await assert.rejects(runtime.start({ ...spec, permissionMode: 'defer' }), /manual approval/)
    const handle = await runtime.start({ ...spec, permissionMode: 'reject-once' })
    assert.equal(handle.processFacts, undefined)
    assert.ok(handle.route?.configOptions.length)
    await handle.close(); assert.equal((await handle.done).rangeExited, true)
  })
})
test('npm shim is unwrapped into a Node entrypoint without a shell', async () => {
  const workspace = await makeWorkspace('allmind-shim-')
  try {
    const script = join(workspace.cwd, 'entry.js'), shim = join(workspace.cwd, 'fake.cmd')
    await writeFile(script, '')
    await writeFile(shim, '@"%dp0%\\node.exe" "%dp0%\\entry.js" %*\r\n')
    assert.deepEqual(await resolveCliCommand(getHarness('kimi-acp')!, { harnessConfig: { command: [shim, 'acp'] } }), [process.execPath, script, 'acp'])
  } finally { await workspace.cleanup() }
})
test('Windows PATH prefers npm CMD over its extensionless Unix shim', { skip: process.platform !== 'win32' }, async () => {
  const workspace = await makeWorkspace('allmind-shim-priority-'), taskOriginalPath = process.env.PATH
  try {
    const program = 'allmind-claude-shim-test', script = join(workspace.cwd, 'entry.js')
    await writeFile(script, '')
    await writeFile(join(workspace.cwd, program), '#!/bin/sh\nexec node entry.js "$@"\n')
    await writeFile(join(workspace.cwd, program + '.cmd'), '@"%dp0%\\node.exe" "%dp0%\\entry.js" %*\r\n')
    process.env.PATH = workspace.cwd
    assert.deepEqual(await resolveCliCommand(getHarness('claude-acp')!, { command: [program, 'acp'] }), [process.execPath, script, 'acp'])
    assert.deepEqual(await resolveCliCommand(getHarness('claude-acp')!, { command: [program + '.cmd', 'acp'] }), [process.execPath, script, 'acp'])
    await assert.rejects(resolveCliCommand(getHarness('claude-acp')!, { command: [join(workspace.cwd, program)] }), /unavailable/)
  } finally {
    if (taskOriginalPath === undefined) delete process.env.PATH; else process.env.PATH = taskOriginalPath
    await workspace.cleanup()
  }
})
test('npm native EXE CMD resolves its literal target without a shell', async () => {
  const workspace = await makeWorkspace('allmind-native-shim-')
  try {
    const targetDir = join(workspace.cwd, 'node_modules', 'opencode-ai', 'bin'), shim = join(workspace.cwd, 'opencode.cmd')
    await mkdir(targetDir, { recursive: true })
    const exe = join(targetDir, 'opencode.exe')
    await writeFile(exe, 'MZ')
    await writeFile(shim, '@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n')
    assert.deepEqual(await resolveCliCommand(getHarness('opencode-acp')!, { command: [shim, 'acp'] }), [exe, 'acp'])
    await writeFile(shim, '"%dp0%\\missing.exe" %*\r\n')
    await assert.rejects(resolveCliCommand(getHarness('opencode-acp')!, { command: [shim] }), /unavailable/)
    assert.deepEqual(await resolveCliCommand(getHarness('opencode-acp')!, { command: [process.execPath, 'acp'] }), [process.execPath, 'acp'])
  } finally { await workspace.cleanup() }
})
test('Windows native EXE wins over CMD; POSIX retains extensionless lookup', async () => {
  const workspace = await makeWorkspace('allmind-native-priority-'), taskOriginalPath = process.env.PATH
  try {
    const program = 'allmind-native-priority-test', native = join(workspace.cwd, program + '.exe')
    await writeFile(native, 'MZ')
    await writeFile(join(workspace.cwd, program), '#!/bin/sh\n')
    await writeFile(join(workspace.cwd, program + '.cmd'), '@"%dp0%\\missing.js" %*\r\n')
    process.env.PATH = workspace.cwd
    assert.deepEqual(await resolveCliCommand(getHarness('kimi-acp')!, { command: [program] }),
      [process.platform === 'win32' ? native : join(workspace.cwd, program)])
    assert.deepEqual(await resolveCliCommand(getHarness('kimi-acp')!, { command: [program + '.exe'] }), [native])
  } finally {
    if (taskOriginalPath === undefined) delete process.env.PATH; else process.env.PATH = taskOriginalPath
    await workspace.cleanup()
  }
})
test('Cursor Windows CMD still selects its latest bundled Node entrypoint', async () => {
  const workspace = await makeWorkspace('allmind-cursor-shim-')
  try {
    const shim = join(workspace.cwd, 'cursor-agent.cmd')
    await writeFile(shim, 'powershell.exe -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*\r\n')
    for (const version of ['2026.9.3-abcdef', '2026.10.2-fedcba']) {
      const dir = join(workspace.cwd, 'versions', version)
      await mkdir(dir, { recursive: true }); await writeFile(join(dir, 'node.exe'), 'MZ'); await writeFile(join(dir, 'index.js'), '')
    }
    const latest = join(workspace.cwd, 'versions', '2026.10.2-fedcba')
    assert.deepEqual(await resolveCliCommand(getHarness('cursor-acp')!, { command: [shim, 'acp'] }),
      [join(latest, 'node.exe'), join(latest, 'index.js'), 'acp'])
  } finally { await workspace.cleanup() }
})
test('Windows missing npm entry continues to the next catalog candidate', { skip: process.platform !== 'win32' }, async () => {
  const workspace = await makeWorkspace('allmind-shim-fallback-'), taskOriginalPath = process.env.PATH
  try {
    const first = 'allmind-shim-missing-first', fallback = 'allmind-shim-existing-second', entry = join(workspace.cwd, 'entry.js')
    await writeFile(join(workspace.cwd, first + '.cmd'), '"%dp0%\\missing.js" %*\r\n')
    await writeFile(join(workspace.cwd, fallback + '.cmd'), '"%dp0%\\entry.js" %*\r\n'); await writeFile(entry, '')
    process.env.PATH = workspace.cwd
    const harness = { ...getHarness('kimi-acp')!, command: [first, 'acp'], fallbackCommands: [[fallback, 'acp']] }
    assert.deepEqual(await resolveCliCommand(harness, { harnessConfig: { command: harness.command } }), [process.execPath, entry, 'acp'])
  } finally {
    if (taskOriginalPath === undefined) delete process.env.PATH; else process.env.PATH = taskOriginalPath
    await workspace.cleanup()
  }
})
