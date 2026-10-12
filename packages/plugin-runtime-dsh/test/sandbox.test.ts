import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { test } from 'node:test'
import {
  assertGrantableRoot,
  createDshAcpExecutor,
  runSandboxRoot,
} from '../src/index.ts'
import { fixtureCommand, makeWorkspace, sinkEvents } from './helpers.ts'

test('the granted root is the deepest common ancestor of the workspace and the dsh home', () => {
  const root = resolve(join(tmpdir(), 'lachesis-data', 'run-1'))
  const cwd = join(root, 'work')
  const dshHome = join(root, 'dsh-home')
  assert.equal(runSandboxRoot(cwd, dshHome), root)
  // A home elsewhere forces a wider ancestor, never a narrower one.
  assert.equal(runSandboxRoot(cwd, join(resolve(tmpdir()), 'homes', 'run-1')), resolve(tmpdir()))
  // Shared prefixes on different branches must not be treated as common.
  assert.equal(runSandboxRoot(join(root, 'work'), join(root, 'workshop', 'home')), root)
})

test('a writable grant is refused for a filesystem root or the user home', () => {
  assert.throws(() => assertGrantableRoot(parse(resolve('/')).root), /filesystem root/)
  assert.throws(() => assertGrantableRoot(homedir()), /user home/)
  assert.throws(() => assertGrantableRoot(join(homedir(), '..')), /user home/)
  assert.equal(assertGrantableRoot(join(tmpdir(), 'lachesis-granted')), join(tmpdir(), 'lachesis-granted'))
})

test('a trusted-transport Run reports trusted-host facts and completes', { timeout: 60_000 }, async (t) => {
  const workspace = await makeWorkspace('lachesis-sandbox-')
  t.after(async () => { await workspace.cleanup() })
  const executor = createDshAcpExecutor({ bindProcessExit: false })
  t.after(async () => { await executor.closeAll() })

  const run = await executor.start({
    cwd: workspace.cwd,
    dshHome: workspace.dshHome,
    provider: 'provider-a',
    model: 'model-a',
    command: fixtureCommand(),
  })
  const events = sinkEvents(run)

  const facts = run.processFacts?.sandbox
  assert.ok(facts, 'the Run must report the boundary it was spawned under')
  assert.equal(facts.boundaryMode, 'trusted-host')
  assert.equal(facts.mode, 'workspace-write')
  assert.equal(facts.harnessEnforcement, 'trusted-host')
  assert.equal('enforcement' in facts, false)
  assert.equal(facts.workspaceRoot, runSandboxRoot(workspace.cwd, workspace.dshHome))
  assert.notEqual(facts.workspaceRoot, parse(facts.workspaceRoot).root, 'a Run must never be granted a filesystem root')
  assert.notEqual(facts.workspaceRoot.toLowerCase(), resolve(homedir()).toLowerCase())
  t.diagnostic(`boundaryMode=${facts.boundaryMode} mode=${facts.mode} workspaceRoot=${facts.workspaceRoot}`)

  const receipt = await run.send('first turn')
  assert.equal(receipt.stopReason, 'end_turn')
  await events.waitFor((event) => event.type === 'prompt_ended')
  await run.close()
  const outcome = await run.done
  assert.equal(outcome.state, 'closed')
  assert.equal(outcome.rangeExited, true)
  assert.equal(outcome.deliveryStatus, 'pending_acceptance')
})
