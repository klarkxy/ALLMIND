import assert from 'node:assert/strict'
import { access, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { Git } from '../src/git.ts'
import { WorkspaceError, isInside } from '../src/index.ts'
import { commitAll, initGit, makeWorkspace, stopped, write } from './helpers.ts'

test('git: two tickets get independent worktrees pinned to the same commit', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-git-par-')
  t.after(ctx.cleanup)
  const git = await initGit(ctx.projectRoot)
  await write(ctx.projectRoot, '.gitignore', '*.log\n')
  await write(ctx.projectRoot, 'app.js', 'module.exports = 1\n')
  await write(ctx.projectRoot, 'shared.js', 'shared\n')
  const base = await commitAll(git, 'init')

  const a = await ctx.ws.prepareRun({ runId: 'run-a', kind: 'git', projectRoot: ctx.projectRoot, targetBranch: 'main' })
  const b = await ctx.ws.prepareRun({ runId: 'run-b', kind: 'git', projectRoot: ctx.projectRoot, targetBranch: 'main' })
  assert.equal(a.baseRef, base)
  assert.equal(b.baseRef, base)
  assert.notEqual(a.workspacePath, b.workspacePath)
  assert.equal(a.workspacePath.startsWith(ctx.ws.executionRoot), true)
  assert.equal(isInside(ctx.storeRoot, a.workspacePath), false)
  assert.equal(isInside(ctx.storeRoot, b.workspacePath), false)
  const listed = await git.text(['worktree', 'list'])
  assert.equal(listed.includes(a.workspacePath), false)
  assert.equal(listed.includes(b.workspacePath), false)

  await write(a.workspacePath, 'ticket-a.js', 'A\n')
  await write(b.workspacePath, 'ticket-b.js', 'B\n')
  await write(a.workspacePath, 'shared.js', 'from-a\n')

  const frozenA = await ctx.ws.freezeDelivery({ runId: 'run-a', deliveryId: 'del-a', worker: stopped })
  const frozenB = await ctx.ws.freezeDelivery({ runId: 'run-b', deliveryId: 'del-b', worker: stopped })
  assert.ok(frozenA.files.some((file) => file.path === 'ticket-a.js' && file.kind === 'added'))
  assert.ok(frozenB.files.some((file) => file.path === 'ticket-b.js' && file.kind === 'added'))
  assert.equal(frozenA.files.some((file) => file.path === 'ticket-b.js'), false)
  assert.ok(frozenA.gitCommit)
  assert.notEqual(frozenA.gitCommit, frozenB.gitCommit)
})

test('git: rework carries the prior delivery commit into a fresh Run', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-git-rework-')
  t.after(ctx.cleanup)
  const git = await initGit(ctx.projectRoot)
  await write(ctx.projectRoot, 'base.txt', 'base\n')
  await commitAll(git, 'init')
  const first = await ctx.ws.prepareRun({ runId: 'run-first', kind: 'git', projectRoot: ctx.projectRoot, targetBranch: 'main' })
  await write(first.workspacePath, 'first.txt', 'first\n')
  const firstDelivery = await ctx.ws.freezeDelivery({ runId: 'run-first', deliveryId: 'del-first', worker: stopped })
  const second = await ctx.ws.prepareRun({ runId: 'run-second', kind: 'git', projectRoot: ctx.projectRoot,
    targetBranch: 'main', seedDeliveryId: 'del-first' })
  assert.equal(second.baseRef, firstDelivery.gitCommit)
  assert.equal(await readFile(join(second.workspacePath, 'first.txt'), 'utf8'), 'first\n')
  await write(second.workspacePath, 'second.txt', 'second\n')
  const secondDelivery = await ctx.ws.freezeDelivery({ runId: 'run-second', deliveryId: 'del-second', worker: stopped })
  assert.deepEqual(secondDelivery.files.map((file) => file.path).sort(), ['first.txt', 'second.txt'])
  const third = await ctx.ws.prepareRun({ runId: 'run-third', kind: 'git', projectRoot: ctx.projectRoot,
    targetBranch: 'main', seedDeliveryId: 'del-second' })
  assert.equal(third.baseRef, secondDelivery.gitCommit)
  const unchangedRework = await ctx.ws.freezeDelivery({ runId: 'run-third', deliveryId: 'del-third', worker: stopped })
  assert.deepEqual(unchangedRework.files.map((file) => file.path).sort(), ['first.txt', 'second.txt'])
  // Lachesis never writes the project; the main agent applies the delivery itself.
  await assert.rejects(access(join(ctx.projectRoot, 'first.txt')))
  await assert.rejects(access(join(ctx.projectRoot, 'second.txt')))
})

test('git: rework can undo an inherited edit without retaining it in the delivery commit', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-git-revert-')
  t.after(ctx.cleanup)
  const git = await initGit(ctx.projectRoot)
  await write(ctx.projectRoot, 'app.txt', 'ORIGINAL\n')
  await write(ctx.projectRoot, 'keep.txt', 'KEEP\n')
  await commitAll(git, 'init')
  const first = await ctx.ws.prepareRun({ runId: 'run-first', kind: 'git', projectRoot: ctx.projectRoot, targetBranch: 'main' })
  await write(first.workspacePath, 'app.txt', 'UNWANTED\n')
  await write(first.workspacePath, 'extra.txt', 'UNWANTED\n')
  await rm(join(first.workspacePath, 'keep.txt'))
  await ctx.ws.freezeDelivery({ runId: 'run-first', deliveryId: 'del-first', worker: stopped })
  const second = await ctx.ws.prepareRun({ runId: 'run-second', kind: 'git', projectRoot: ctx.projectRoot,
    targetBranch: 'main', seedDeliveryId: 'del-first' })
  await write(second.workspacePath, 'app.txt', 'ORIGINAL\n')
  await rm(join(second.workspacePath, 'extra.txt'))
  await write(second.workspacePath, 'keep.txt', 'KEEP\n')
  const undone = await ctx.ws.freezeDelivery({ runId: 'run-second', deliveryId: 'del-second', worker: stopped })
  assert.deepEqual(undone.files, [])
  const service = new Git('git', ctx.ws.serviceGitDir(ctx.projectRoot))
  assert.equal(await service.text(['show', `${undone.gitCommit}:app.txt`]), 'ORIGINAL')
  assert.equal(await service.text(['show', `${undone.gitCommit}:keep.txt`]), 'KEEP')
  assert.notEqual((await service.run(['cat-file', '-e', `${undone.gitCommit}:extra.txt`], { allowFailure: true })).code, 0)
  assert.notEqual((await git.run(['cat-file', '-e', `${undone.gitCommit}^{commit}`], { allowFailure: true })).code, 0)
  // The delivery commit lives only in Lachesis's service dir; the target is untouched.
  await assert.rejects(readFile(join(ctx.projectRoot, 'extra.txt')))
})

test('git: freeze captures untracked, binary, deletes; drops ignored and secrets', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-git-frz-')
  t.after(ctx.cleanup)
  const git = await initGit(ctx.projectRoot)
  await write(ctx.projectRoot, '.gitignore', '*.log\n')
  await write(ctx.projectRoot, 'app.js', 'keep\n')
  await write(ctx.projectRoot, 'gone.js', 'bye\n')
  await commitAll(git, 'init')

  const prepared = await ctx.ws.prepareRun({
    runId: 'run-1',
    kind: 'git',
    projectRoot: ctx.projectRoot,
    targetBranch: 'main',
  })
  await write(prepared.workspacePath, 'app.js', 'changed\n')
  await write(prepared.workspacePath, 'new.js', 'untracked\n')
  await write(prepared.workspacePath, 'noise.log', 'ignored\n')
  await write(prepared.workspacePath, '.env', 'SECRET=1\n')
  await write(prepared.workspacePath, 'blob.bin', Buffer.from([0, 1, 2, 3, 0]))
  const { rm } = await import('node:fs/promises')
  await rm(join(prepared.workspacePath, 'gone.js'))

  const frozen = await ctx.ws.freezeDelivery({ runId: 'run-1', deliveryId: 'del-1', worker: stopped })
  const kinds = Object.fromEntries(frozen.files.map((file) => [file.path, file]))
  assert.equal(kinds['app.js']?.kind, 'modified')
  assert.equal(kinds['new.js']?.kind, 'added')
  assert.equal(kinds['gone.js']?.kind, 'deleted')
  assert.equal(kinds['blob.bin']?.binary, true)
  assert.equal(kinds['blob.bin']?.kind, 'added')
  assert.equal(kinds['noise.log'], undefined)
  assert.equal(kinds['.env'], undefined)
  assert.ok(frozen.filtered.some((item) => item.path === 'noise.log' && item.reason === 'ignored'))
  assert.ok(frozen.filtered.some((item) => item.path === '.env' && item.reason === 'sensitive'))
  const bytes = await ctx.ws.readDeliveryFile('del-1', 'new.js')
  assert.equal(Buffer.from(bytes.bytes).toString('utf8'), 'untracked\n')
})

test('git: repeated delivery ID cannot replace manifest or Git ref', { timeout: 60_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-git-immutable-')
  t.after(ctx.cleanup)
  const git = await initGit(ctx.projectRoot)
  await write(ctx.projectRoot, 'app.js', 'base\n')
  const base = await commitAll(git, 'init')
  const run = await ctx.ws.prepareRun({ runId: 'run-immutable', kind: 'git', projectRoot: ctx.projectRoot, targetBranch: 'main' })
  await write(run.workspacePath, 'app.js', 'first\n')
  const service = new Git('git', ctx.ws.serviceGitDir(ctx.projectRoot))
  const operatorRefs = await git.text(['show-ref'])
  const orphanRef = 'refs/lachesis/deliveries/orphan-delivery'
  await service.run(['update-ref', orphanRef, base])
  await assert.rejects(() => ctx.ws.freezeDelivery({ runId: 'run-immutable', deliveryId: 'orphan-delivery', worker: stopped }),
    (error: unknown) => error instanceof WorkspaceError && error.code === 'git_failed')
  assert.equal(await service.text(['rev-parse', orphanRef]), base)
  await assert.rejects(access(join(ctx.storeRoot, 'deliveries', 'orphan-delivery')))
  assert.equal(await git.text(['show-ref']), operatorRefs)

  const first = await ctx.ws.freezeDelivery({ runId: 'run-immutable', deliveryId: 'del-immutable', worker: stopped })
  const ref = 'refs/lachesis/deliveries/del-immutable'
  assert.equal(await service.text(['rev-parse', ref]), first.gitCommit)
  assert.equal(await git.text(['show-ref']), operatorRefs)
  await access(run.workspacePath)
  const bytes = await ctx.ws.readDeliveryFile('del-immutable', 'app.js')
  assert.equal(Buffer.from(bytes.bytes).toString('utf8'), 'first\n')
  await assert.rejects(() => ctx.ws.freezeDelivery({ runId: 'run-immutable', deliveryId: 'del-immutable', worker: stopped }),
    (error: unknown) => error instanceof WorkspaceError && error.code === 'invalid_id')
  const manifest = JSON.parse(await readFile(join(ctx.storeRoot, 'deliveries', 'del-immutable', 'manifest.json'), 'utf8'))
  assert.deepEqual(manifest, first)
  assert.equal(await service.text(['rev-parse', ref]), first.gitCommit)
  assert.notEqual((await git.run(['rev-parse', '--verify', ref], { allowFailure: true })).code, 0)
})

test('git: freeze without a stop proof is refused', { timeout: 30_000 }, async (t) => {
  const ctx = await makeWorkspace('lachesis-git-stop-')
  t.after(ctx.cleanup)
  const git = await initGit(ctx.projectRoot)
  await write(ctx.projectRoot, 'app.js', 'x\n')
  await commitAll(git, 'init')
  await ctx.ws.prepareRun({ runId: 'run-s', kind: 'git', projectRoot: ctx.projectRoot, targetBranch: 'main' })
  await assert.rejects(
    () => ctx.ws.freezeDelivery({ runId: 'run-s', deliveryId: 'del-s', worker: {} }),
    (error: unknown) => error instanceof WorkspaceError && error.code === 'worker_unproven',
  )
})
