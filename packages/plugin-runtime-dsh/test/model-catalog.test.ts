import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { getHarness } from '@allmind/contracts'
import { LocalHarnessRuntime, matchModel, modelCatalog, profileModelId, selectModelWire, type ModelEntry } from '../src/index.ts'
import { resolveCliProgram } from '../src/cli/command.ts'

const option = (id: string, currentValue: string, values: Array<{ value: string; name?: string }>): SessionConfigOption =>
  ({ id, name: id, type: 'select', currentValue, options: values.map((v) => ({ value: v.value, name: v.name ?? v.value })) }) as SessionConfigOption

const ids = (entries: ModelEntry[]) => entries.map((entry) => entry.modelId)

test('profileModelId decodes MiniMax wires, zcode backslashes and passes the rest through', () => {
  assert.equal(profileModelId('minimax', 'm:minimax:MiniMax-M3.1-Flash-Preview:u'), 'minimax/MiniMax-M3.1-Flash-Preview')
  assert.equal(profileModelId('minimax', 'm:minimax:MiniMax-M3.1-Flash-Preview:v:thinking'), 'minimax/MiniMax-M3.1-Flash-Preview#thinking')
  assert.equal(profileModelId('minimax', 'm:provider:a%2Fb:v:variant%2B1'), 'provider/a/b#variant+1')
  assert.equal(profileModelId('zcode', 'zhipu\\glm-4.6'), 'zhipu/glm-4.6')
  assert.equal(profileModelId('kimi', 'kimi-k2'), 'kimi-k2')
})

test('modelCatalog merges config options first and deduplicates session models by wire value', () => {
  const catalog = modelCatalog('kimi', [
    option('model', 'a-model', [{ value: 'a-model', name: 'A' }, { value: 'b-model', name: 'B' }]),
  ], [{ modelId: 'b-model', name: 'B again' }, { modelId: 'c-model', name: 'C' }], 'a-model')
  assert.deepEqual(ids(catalog), ['a-model', 'b-model', 'c-model'])
  assert.equal(catalog[0]!.source, 'config_option')
  assert.equal(catalog[1]!.source, 'config_option')
  assert.equal(catalog[2]!.source, 'session_models')
  assert.equal(catalog[0]!.isCurrent, true)
  assert.equal(catalog[2]!.name, 'C')
  assert.equal(catalog[2]!.provider, null)
  assert.equal(catalog[2]!.variant, null)
})

test('matchModel resolves MiniMax variants without ever silently substituting', () => {
  const catalog = modelCatalog('minimax', [
    option('model', 'm:minimax:MiniMax-M3.1-Flash-Preview:u', [
      { value: 'm:minimax:MiniMax-M3.1-Flash-Preview:u', name: 'Flash' },
      { value: 'm:minimax:MiniMax-M3.1-Flash-Preview:v:thinking', name: 'Flash thinking' },
      { value: 'm:minimax:Other:u', name: 'Other' },
    ]),
  ])
  const ambiguous = matchModel('minimax', 'MiniMax-M3.1-Flash-Preview', catalog)
  assert.equal(ambiguous.status, 'ambiguous')
  assert.equal(ambiguous.match, null)
  assert.deepEqual(ids(ambiguous.candidates), ['minimax/MiniMax-M3.1-Flash-Preview', 'minimax/MiniMax-M3.1-Flash-Preview#thinking'])
  const variant = matchModel('minimax', 'minimax/MiniMax-M3.1-Flash-Preview#thinking', catalog)
  assert.equal(variant.status, 'exact')
  assert.equal(variant.match?.wireValue, 'm:minimax:MiniMax-M3.1-Flash-Preview:v:thinking')
  const plain = matchModel('minimax', 'minimax/MiniMax-M3.1-Flash-Preview', catalog)
  assert.equal(plain.status, 'exact')
  assert.equal(plain.match?.wireValue, 'm:minimax:MiniMax-M3.1-Flash-Preview:u')
  const singleVariant = modelCatalog('minimax', [
    option('model', 'x', [{ value: 'm:minimax:MiniMax-M3.1-Flash-Preview:v:thinking', name: 'Flash thinking' }, { value: 'm:minimax:Other:u', name: 'Other' }]),
  ])
  const unique = matchModel('minimax', 'MiniMax-M3.1-Flash-Preview', singleVariant)
  assert.equal(unique.status, 'unique')
  assert.equal(unique.match?.wireValue, 'm:minimax:MiniMax-M3.1-Flash-Preview:v:thinking')
})

test('matchModel treats zcode separators as equivalent and never selects display names', () => {
  const catalog = modelCatalog('zcode', [
    option('model', 'zhipu\\glm-4.6', [{ value: 'zhipu\\glm-4.6', name: 'GLM 4.6' }, { value: 'zhipu\\glm-4.5', name: 'GLM 4.5' }]),
  ])
  assert.equal(matchModel('zcode', 'zhipu/glm-4.6', catalog).status, 'exact')
  assert.equal(matchModel('zcode', 'zhipu\\glm-4.6', catalog).status, 'exact')
  const byModelPart = matchModel('zcode', 'glm-4.6', catalog)
  assert.equal(byModelPart.status, 'unique')
  assert.equal(byModelPart.match?.wireValue, 'zhipu\\glm-4.6')
  const named = matchModel('zcode', 'GLM 4.6', catalog)
  assert.equal(named.status, 'none')
  assert.equal(named.match, null)
  assert.ok(named.candidates.length > 0)
})

test('selectModelWire reports ambiguity and suggestions in error text', () => {
  const catalog = modelCatalog('minimax', [
    option('model', 'm:minimax:X:u', [
      { value: 'm:minimax:X:u', name: 'X' },
      { value: 'm:minimax:X:v:thinking', name: 'X thinking' },
      { value: 'm:minimax:Unrelated:u', name: 'Unrelated' },
    ]),
  ])
  assert.throws(() => selectModelWire('minimax', 'X', catalog), /matches several models: minimax\/X, minimax\/X#thinking; choose one/)
  assert.throws(() => selectModelWire('minimax', 'nope', catalog), /does not advertise model nope/)
  assert.throws(() => selectModelWire('minimax', 'Unrelate', catalog), /similar models: minimax\/Unrelated/)
  assert.equal(selectModelWire('minimax', 'm:minimax:X:v:thinking', catalog).wireValue, 'm:minimax:X:v:thinking')
})

test('matchModel falls back to session models when the model option is absent', () => {
  const catalog = modelCatalog('kimi', [], [{ modelId: 'provider/deep', name: 'Deep' }], 'provider/deep')
  const match = matchModel('kimi', 'provider/deep', catalog)
  assert.equal(match.status, 'exact')
  assert.equal(match.match?.source, 'session_models')
  assert.equal(match.match?.provider, 'provider')
})

test('resolveCliProgram resolves a cmd shim to its entry and reports source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allmind-program-'))
  try {
    const entry = join(root, 'entry.js')
    const shim = join(root, 'tool.cmd')
    await writeFile(entry, 'process.exit(0)\n')
    await writeFile(shim, '@echo off\r\n"%dp0%\\entry.js" %*\r\n')
    const harness = { ...getHarness('kimi-acp')!, command: [shim, 'acp'] }
    const resolved = await resolveCliProgram(harness, {})
    assert.equal(resolved.path, entry)
    assert.deepEqual(resolved.argv, [process.execPath, entry, 'acp'])
    assert.deepEqual(resolved.programArgv, [process.execPath, entry])
    assert.equal(resolved.source, 'default')
    const overridden = await resolveCliProgram(harness, { command: [shim, 'acp'] })
    assert.equal(overridden.source, 'default')
    const configured = await resolveCliProgram(harness, { command: [process.execPath, entry] })
    assert.equal(configured.source, 'configured')
    assert.equal(configured.path, process.execPath)
    assert.deepEqual(configured.argv, [process.execPath, entry])
    assert.deepEqual(configured.programArgv, [process.execPath, entry])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolveCliProgram splits harness args from the program for default and fallback sources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allmind-program-'))
  try {
    const primary = join(root, 'primary')
    const fallback = join(root, 'fallback')
    await writeFile(primary, 'MZ')
    await writeFile(fallback, 'MZ')
    const harness = { ...getHarness('kimi-acp')!, command: [primary, 'acp'], fallbackCommands: [[fallback, 'acp']] }
    const resolved = await resolveCliProgram(harness, {})
    assert.equal(resolved.source, 'default')
    assert.deepEqual(resolved.programArgv, [primary])
    assert.deepEqual(resolved.argv, [primary, 'acp'])
    const missingPrimary = { ...harness, command: [join(root, 'absent'), 'acp'] }
    const fb = await resolveCliProgram(missingPrimary, {})
    assert.equal(fb.source, 'fallback')
    assert.deepEqual(fb.programArgv, [fallback])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('inspectExecutable reports version, failures, hang and a missing program', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allmind-inspect-'))
  const runtime = new LocalHarnessRuntime({ bindProcessExit: false, disposeGraceMs: 100, disposeTimeoutMs: 2000 })
  try {
    const versionScript = join(root, 'version.mjs')
    const failScript = join(root, 'fail.mjs')
    const hangScript = join(root, 'hang.mjs')
    await writeFile(versionScript, "process.stdout.write('fixture-cli 3.2.1-beta.2\\n')\n")
    await writeFile(failScript, "process.stderr.write('broken 9.9\\n'); process.exit(7)\n")
    await writeFile(hangScript, 'setInterval(() => {}, 1000)\n')
    const found = await runtime.inspectExecutable('kimi-acp', { command: [process.execPath, versionScript] })
    assert.equal(found.program.status, 'found')
    assert.equal(found.program.source, 'configured')
    assert.equal(found.launch.status, 'passed')
    assert.equal(found.launch.version, '3.2.1-beta.2')
    const failed = await runtime.inspectExecutable('kimi-acp', { command: [process.execPath, failScript] })
    assert.equal(failed.launch.status, 'failed')
    assert.equal(failed.launch.exitCode, 7)
    assert.match(failed.launch.detail ?? '', /exited 7/)
    const timed = await runtime.inspectExecutable('kimi-acp', { command: [process.execPath, hangScript] })
    assert.equal(timed.launch.status, 'failed')
    assert.match(timed.launch.detail ?? '', /timed out/)
    const missing = await runtime.inspectExecutable('kimi-acp', { command: ['allmind-definitely-missing-9z8y7x'] })
    assert.equal(missing.program.status, 'missing')
    assert.equal(missing.launch.status, 'skipped')
    const dsh = await runtime.inspectExecutable('dsh-acp-0.1.7', {})
    assert.equal(dsh.program.source, 'pinned')
    assert.equal(dsh.launch.status, 'skipped')
    assert.equal(dsh.launch.version, '0.1.7-alpha.2')
  } finally {
    await runtime.closeAll().catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})
