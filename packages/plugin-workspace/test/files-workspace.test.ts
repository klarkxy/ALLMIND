import assert from 'node:assert/strict'
import { access, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeWorkspace, stopped, write } from './helpers.ts'

test('files: two tickets snapshot independently', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-files-par-')
  t.after(ctx.cleanup)
  await write(ctx.projectRoot, '.gitignore', '*.log\n')
  await write(ctx.projectRoot, 'app.js', 'base\n')
  await write(ctx.projectRoot, 'keep.txt', 'keep\n')

  const a = await ctx.ws.prepareRun({ runId: 'run-a', kind: 'files', projectRoot: ctx.projectRoot, targetBranch: null })
  const b = await ctx.ws.prepareRun({ runId: 'run-b', kind: 'files', projectRoot: ctx.projectRoot, targetBranch: null })
  assert.notEqual(a.workspacePath, b.workspacePath)
  assert.ok(a.baseRef?.startsWith('files:'))
  await write(a.workspacePath, 'a-only.js', 'A\n')
  await write(b.workspacePath, 'b-only.js', 'B\n')
  const frozenA = await ctx.ws.freezeDelivery({ runId: 'run-a', deliveryId: 'del-a', worker: stopped })
  const frozenB = await ctx.ws.freezeDelivery({ runId: 'run-b', deliveryId: 'del-b', worker: stopped })
  assert.ok(frozenA.files.some((file) => file.path === 'a-only.js'))
  assert.equal(frozenA.files.some((file) => file.path === 'b-only.js'), false)
  assert.ok(frozenB.files.some((file) => file.path === 'b-only.js'))
})

test('files: rework starts with the frozen prior delivery and keeps cumulative changes', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-files-rework-')
  t.after(ctx.cleanup)
  await write(ctx.projectRoot, 'base.txt', 'base\n')
  const first = await ctx.ws.prepareRun({ runId: 'run-first', kind: 'files', projectRoot: ctx.projectRoot, targetBranch: null })
  await write(first.workspacePath, 'first.txt', 'first\n')
  await ctx.ws.freezeDelivery({ runId: 'run-first', deliveryId: 'del-first', worker: stopped })
  const second = await ctx.ws.prepareRun({ runId: 'run-second', kind: 'files', projectRoot: ctx.projectRoot,
    targetBranch: null, seedDeliveryId: 'del-first' })
  assert.equal(await readFile(join(second.workspacePath, 'first.txt'), 'utf8'), 'first\n')
  await write(second.workspacePath, 'second.txt', 'second\n')
  const frozen = await ctx.ws.freezeDelivery({ runId: 'run-second', deliveryId: 'del-second', worker: stopped })
  assert.deepEqual(frozen.files.map((file) => file.path).sort(), ['first.txt', 'second.txt'])
  // Lachesis never writes the project; the main agent applies the delivery itself.
  await assert.rejects(access(join(ctx.projectRoot, 'first.txt')))
  await assert.rejects(access(join(ctx.projectRoot, 'second.txt')))
})

test('files: rework retains the original merge base and conflicts with external edits', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-files-rework-conflict-')
  t.after(ctx.cleanup)
  await write(ctx.projectRoot, 'app.txt', 'original\n')
  const first = await ctx.ws.prepareRun({ runId: 'run-first', kind: 'files', projectRoot: ctx.projectRoot, targetBranch: null })
  await write(first.workspacePath, 'app.txt', 'worker\n')
  await ctx.ws.freezeDelivery({ runId: 'run-first', deliveryId: 'del-first', worker: stopped })
  await write(ctx.projectRoot, 'app.txt', 'external\n')
  const second = await ctx.ws.prepareRun({ runId: 'run-second', kind: 'files', projectRoot: ctx.projectRoot,
    targetBranch: null, seedDeliveryId: 'del-first' })
  assert.equal(Buffer.from(await ctx.ws.readBaselineBytes(second.runId, 'app.txt')).toString('utf8'), 'original\n')
  assert.equal(await readFile(join(second.workspacePath, 'app.txt'), 'utf8'), 'worker\n')
  await ctx.ws.freezeDelivery({ runId: 'run-second', deliveryId: 'del-second', worker: stopped })
  // The external edit is untouched; reconciliation is the main agent's job.
  assert.equal(await readFile(join(ctx.projectRoot, 'app.txt'), 'utf8'), 'external\n')
})

test('files: freeze untracked/binary/delete; filter ignored and secrets', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-files-frz-')
  t.after(ctx.cleanup)
  await write(ctx.projectRoot, '.gitignore', '*.log\n')
  await write(ctx.projectRoot, 'app.js', 'base\n')
  await write(ctx.projectRoot, 'gone.js', 'bye\n')
  const prepared = await ctx.ws.prepareRun({
    runId: 'run-1',
    kind: 'files',
    projectRoot: ctx.projectRoot,
    targetBranch: null,
  })
  await write(prepared.workspacePath, 'app.js', 'changed\n')
  await write(prepared.workspacePath, 'new.js', 'untracked\n')
  await write(prepared.workspacePath, 'noise.log', 'ignored\n')
  await write(prepared.workspacePath, '.env', 'SECRET=1\n')
  await write(prepared.workspacePath, 'blob.bin', Buffer.from([0, 9, 0]))
  const { rm } = await import('node:fs/promises')
  await rm(join(prepared.workspacePath, 'gone.js'))
  const frozen = await ctx.ws.freezeDelivery({ runId: 'run-1', deliveryId: 'del-1', worker: stopped })
  const kinds = Object.fromEntries(frozen.files.map((file) => [file.path, file]))
  assert.equal(kinds['app.js']?.kind, 'modified')
  assert.equal(kinds['new.js']?.kind, 'added')
  assert.equal(kinds['gone.js']?.kind, 'deleted')
  assert.equal(kinds['blob.bin']?.binary, true)
  assert.equal(kinds['noise.log'], undefined)
  assert.equal(kinds['.env'], undefined)
})

test('files: top-level .lachesis-refs never enters a delivery or checkpoint', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-files-refs-')
  t.after(ctx.cleanup)
  await write(ctx.projectRoot, 'app.js', 'base\n')
  const prepared = await ctx.ws.prepareRun({ runId: 'run-refs', kind: 'files', projectRoot: ctx.projectRoot, targetBranch: null })
  await write(prepared.workspacePath, 'result.txt', 'done\n')
  await write(prepared.workspacePath, '.lachesis-refs/notes.md', 'attachment\n')
  await write(prepared.workspacePath, '.lachesis-refs/nested/spec.txt', 'edited by worker\n')
  await write(prepared.workspacePath, 'src/.lachesis-refs/inner.txt', 'nested is not reserved\n')
  const frozen = await ctx.ws.freezeDelivery({ runId: 'run-refs', deliveryId: 'del-refs', worker: stopped })
  const paths = frozen.files.map((file) => file.path)
  assert.ok(paths.includes('result.txt'))
  assert.equal(paths.some((path) => path.startsWith('.lachesis-refs')), false)
  // Only the top-level directory is reserved; a same-named nested dir is content.
  assert.ok(paths.includes('src/.lachesis-refs/inner.txt'))
  const checkpoint = await ctx.ws.saveCheckpoint({ runId: 'run-refs', checkpointId: 'ck-refs', worker: stopped })
  assert.equal(checkpoint.files.some((file) => file.path.startsWith('.lachesis-refs')), false)
})

test('files: freezing a delivery never touches the project target', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-files-target-')
  t.after(ctx.cleanup)
  await write(ctx.projectRoot, 'app.js', 'base\n')
  await write(ctx.projectRoot, 'stay.js', 'stay\n')
  const prepared = await ctx.ws.prepareRun({
    runId: 'run-nt',
    kind: 'files',
    projectRoot: ctx.projectRoot,
    targetBranch: null,
  })
  await write(prepared.workspacePath, 'app.js', 'from-worker\n')
  await write(prepared.workspacePath, 'extra.js', 'new\n')
  const frozen = await ctx.ws.freezeDelivery({ runId: 'run-nt', deliveryId: 'del-nt', worker: stopped })
  assert.equal(frozen.files.length, 2)
  assert.equal(await readFile(join(ctx.projectRoot, 'app.js'), 'utf8'), 'base\n')
  await assert.rejects(access(join(ctx.projectRoot, 'extra.js')))
})

test('files: sensitive source files stay out of the baseline and the worker view', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-files-secret-')
  t.after(ctx.cleanup)
  const secret = 'SECRET=fake\n'
  await write(ctx.projectRoot, 'app.js', 'v1\n')
  await write(ctx.projectRoot, '.env', secret)
  await write(ctx.projectRoot, 'config/.env.local', secret)
  await write(ctx.projectRoot, 'secrets/id_ed25519', 'PRIVATE\n')
  const prepared = await ctx.ws.prepareRun({
    runId: 'run-secret', kind: 'files', projectRoot: ctx.projectRoot, targetBranch: null,
  })
  assert.ok(prepared.baselineId)
  await assert.rejects(access(join(prepared.workspacePath, '.env')))
  await assert.rejects(access(join(prepared.workspacePath, 'config', '.env.local')))
  await assert.rejects(access(join(prepared.workspacePath, 'secrets', 'id_ed25519')))
  assert.equal(await readFile(join(prepared.workspacePath, 'app.js'), 'utf8'), 'v1\n')
  const manifest = JSON.parse(await readFile(join(ctx.storeRoot, 'baselines', prepared.baselineId, 'manifest.json'), 'utf8')) as {
    files: { path: string }[]
  }
  assert.equal(manifest.files.some((file) => file.path === '.env' || file.path.endsWith('.env.local') || file.path.endsWith('id_ed25519')), false)
  assert.equal(await treeContains(join(ctx.storeRoot, 'blobs'), secret), false)
  assert.equal(await treeContains(join(ctx.storeRoot, 'baselines'), secret), false)
  assert.equal(await treeContains(prepared.executionPath ?? prepared.workspacePath, secret), false)
  await assert.rejects(() => ctx.ws.readBaselineBytes('run-secret', '.env'))

  await write(prepared.workspacePath, 'app.js', 'v2\n')
  const frozen = await ctx.ws.freezeDelivery({ runId: 'run-secret', deliveryId: 'del-secret', worker: stopped })
  assert.equal(frozen.files.some((file) => file.path === 'app.js' && file.kind === 'modified'), true)
  assert.equal(frozen.files.some((file) => file.kind === 'deleted' && (file.path === '.env' || file.path.includes('.env') || file.path.includes('id_ed25519'))), false)
  // The project target keeps its own bytes; Lachesis never writes it.
  assert.equal(await readFile(join(ctx.projectRoot, 'app.js'), 'utf8'), 'v1\n')
  assert.equal(await readFile(join(ctx.projectRoot, '.env'), 'utf8'), secret)
  assert.equal(await readFile(join(ctx.projectRoot, 'config', '.env.local'), 'utf8'), secret)
  assert.equal(await readFile(join(ctx.projectRoot, 'secrets', 'id_ed25519'), 'utf8'), 'PRIVATE\n')
})

async function treeContains(root: string, needle: string): Promise<boolean> {
  const needleBytes = Buffer.from(needle)
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (!dir) continue
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(path)
      else if (entry.isFile() && (await readFile(path)).includes(needleBytes)) return true
    }
  }
  return false
}
