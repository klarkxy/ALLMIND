import assert from 'node:assert/strict'
import { readFile, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { WorkspaceError, checkDeliveryScope } from '../src/index.ts'
import { spawnArgv } from '../src/spawn.ts'
import { makeWorkspace, stopped, write } from './helpers.ts'

test('scope checks exact files, subtree ownership and read-only exclusions', () => {
  const files = ['src/a.ts', 'src/nested/b.ts', 'src2/a.ts', 'README.md'].map((path) => ({ path }))
  assert.deepEqual(checkDeliveryScope(files, ['src/', 'README.md'], ['src/nested/']),
    ['src/nested/b.ts', 'src2/a.ts'])
  assert.deepEqual(checkDeliveryScope(files, [], ['README.md']), ['README.md'])
  assert.throws(() => checkDeliveryScope(files, ['../outside'], []))
  assert.throws(() => checkDeliveryScope(files, ['src/*.ts'], []))
  assert.deepEqual(checkDeliveryScope([{ path: '../escape' }], [], []), ['../escape'])
  if (process.platform === 'win32') {
    assert.deepEqual(checkDeliveryScope([{ path: 'SRC/Secret.ts' }], [], ['src/']), ['SRC/Secret.ts'])
    assert.deepEqual(checkDeliveryScope([{ path: 'SRC/Allowed.ts' }], ['src/'], []), [])
  }
})

test('canonical target lock serializes aliases and nested roots', async (t) => {
  const ctx = await makeWorkspace('lachesis-lock-')
  t.after(ctx.cleanup)
  const alias = resolve(ctx.projectRoot, '..', 'project')
  assert.equal(await ctx.ws.targetKey(alias), await ctx.ws.targetKey(ctx.projectRoot))
  await write(ctx.projectRoot, 'sub/keep.txt', 'x')
  let release!: () => void
  const gate = new Promise<void>((done) => { release = done })
  let entered!: () => void
  const firstEntered = new Promise<void>((done) => { entered = done })
  const events: string[] = []
  const first = ctx.ws.withTargetLock(ctx.projectRoot, async () => {
    events.push('first-enter')
    entered()
    await gate
    events.push('first-exit')
  })
  await firstEntered
  const second = ctx.ws.withTargetLock(join(ctx.projectRoot, 'sub'), async () => {
    events.push('second-enter')
  })
  await new Promise((done) => setTimeout(done, 50))
  assert.deepEqual(events, ['first-enter'])
  release()
  await Promise.all([first, second])
  assert.deepEqual(events, ['first-enter', 'first-exit', 'second-enter'])
})

test('freezing never writes the project target', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-digest-')
  t.after(ctx.cleanup)
  await write(ctx.projectRoot, 'changed.txt', 'base')
  await write(ctx.projectRoot, 'untouched.txt', 'old')
  const run = await ctx.ws.prepareRun({ runId: 'run-digest', kind: 'files', projectRoot: ctx.projectRoot, targetBranch: null })
  await write(run.workspacePath, 'changed.txt', 'candidate')
  await ctx.ws.freezeDelivery({ runId: 'run-digest', deliveryId: 'del-digest', worker: stopped })
  assert.equal(await readFile(join(ctx.projectRoot, 'changed.txt'), 'utf8'), 'base')
  assert.equal(await readFile(join(ctx.projectRoot, 'untouched.txt'), 'utf8'), 'old')
})

test('rework refuses a modified baseline', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-legacy-')
  t.after(ctx.cleanup)
  await write(ctx.projectRoot, 'app.txt', 'base')
  const run = await ctx.ws.prepareRun({ runId: 'run-legacy', kind: 'files', projectRoot: ctx.projectRoot, targetBranch: null })
  await write(run.workspacePath, 'app.txt', 'candidate')
  await ctx.ws.freezeDelivery({ runId: 'run-legacy', deliveryId: 'del-legacy', worker: stopped })
  assert.equal(await readFile(join(ctx.projectRoot, 'app.txt'), 'utf8'), 'base')
  assert.ok(run.baselineId)
  const captured = JSON.parse(await readFile(join(ctx.storeRoot, 'baselines', run.baselineId, 'manifest.json'), 'utf8')) as {
    files: { path: string; sha256: string }[]
  }
  const baselineFile = captured.files.find((entry) => entry.path === 'app.txt')
  assert.ok(baselineFile)
  await writeFile(ctx.ws.blobPath(baselineFile.sha256), 'tampered')
  await assert.rejects(() => ctx.ws.prepareRun({ runId: 'run-rework', kind: 'files',
    projectRoot: ctx.projectRoot, targetBranch: null, seedDeliveryId: 'del-legacy' }),
  (error: unknown) => error instanceof WorkspaceError && error.code === 'store_corrupt')
})

test('snapshot refuses linked managed files before copying', async (t) => {
  const ctx = await makeWorkspace('lachesis-linked-')
  t.after(ctx.cleanup)
  await write(ctx.projectRoot, 'real.txt', 'real')
  try { await symlink(join(ctx.projectRoot, 'real.txt'), join(ctx.projectRoot, 'link.txt')) }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return
    throw error
  }
  await assert.rejects(() => ctx.ws.prepareRun({ runId: 'run-link', kind: 'files',
    projectRoot: ctx.projectRoot, targetBranch: null }), /symbolic link/)
})

test('timed-out managed process never reports a successful completion', { timeout: 20_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-timeout-')
  t.after(ctx.cleanup)
  try {
    const result = await spawnArgv(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      cwd: ctx.projectRoot, timeoutMs: 200, allowFailure: true,
    })
    assert.equal(result.code, null)
    assert.equal(result.signal, 'SIGKILL')
  } catch (error) {
    // Hosts that deny process-tree cleanup must retain the recovery fence.
    assert.equal((error as { code?: string }).code, 'recovery_required')
  }
})
