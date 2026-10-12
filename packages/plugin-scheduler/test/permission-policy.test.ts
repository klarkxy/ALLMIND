import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { decidePermission, pathWithin, type PermissionRuleContext } from '../src/permission-policy.ts'

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'lachesis-policy-'))
  // Production layout: the run workspace and tmp live inside the data root.
  const dataRoot = join(root, 'data')
  const workspaceRoot = join(dataRoot, 'execution', 'run', 'box', 'work')
  const tmp = join(dataRoot, 'execution', 'run', 'tmp')
  const outside = join(root, 'outside')
  const protectedRoot = join(root, 'project')
  await Promise.all([workspaceRoot, tmp, outside, protectedRoot, dataRoot].map((dir) => mkdir(dir, { recursive: true })))
  const ctx = (attendance: 'manual' | 'bounded-unattended' = 'manual', readOnly = false): PermissionRuleContext => ({
    workspaceRoot,
    writableRoots: [workspaceRoot, tmp],
    readRoots: [],
    protectedRoots: [protectedRoot, dataRoot],
    attendance,
    readOnly,
  })
  return { root, workspaceRoot, tmp, outside, protectedRoot, dataRoot, ctx,
    cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('fetch is denied and think/switch_mode are allowed without paths', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  assert.deepEqual(await decidePermission({ toolKind: 'fetch' }, s.ctx()), { decision: 'deny', reason: 'fetch is disabled for workers' })
  assert.equal((await decidePermission({ toolKind: 'think' }, s.ctx())).decision, 'allow')
  assert.equal((await decidePermission({ toolKind: 'switch_mode' }, s.ctx())).decision, 'allow')
})

test('execute allows a plain command and denies tripwires', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  assert.equal((await decidePermission({ toolKind: 'execute', rawInput: { command: 'pnpm test' } }, s.ctx())).decision, 'allow')
  const push = await decidePermission({ toolKind: 'execute', rawInput: { command: 'git push origin main' } }, s.ctx())
  assert.equal(push.decision, 'deny')
  assert.match(push.reason, /egress rule/)
  assert.equal((await decidePermission({ toolKind: 'execute', rawInput: { command: ['pwsh', '-c', `curl http://example.com`] } }, s.ctx())).decision, 'deny')
  assert.equal((await decidePermission({ toolKind: 'execute', title: 'gh release create v1' }, s.ctx())).decision, 'deny')
})

test('execute denies a command that names a protected path', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const separators = process.platform === 'win32' ? [s.protectedRoot, s.protectedRoot.replaceAll('\\', '/')] : [s.protectedRoot]
  for (const form of separators) {
    const decision = await decidePermission({ toolKind: 'execute', rawInput: { command: `type "${form}\\secret.txt"` } }, s.ctx())
    assert.equal(decision.decision, 'deny', `expected denial for ${form}`)
    assert.match(decision.reason, /protected path/)
  }
  if (process.platform === 'win32') {
    const decision = await decidePermission({ toolKind: 'execute', rawInput: { command: `type "${s.protectedRoot.toUpperCase()}\\SECRET.TXT"` } }, s.ctx())
    assert.equal(decision.decision, 'deny')
  }
  // A lookalike sibling prefix is not inside the protected root's text form,
  // but this check is text matching on absolute paths, so only exact-root
  // prefixes count; unrelated absolute paths stay allowed.
  assert.equal((await decidePermission({ toolKind: 'execute', rawInput: { command: '"C:\\Program Files\\tool\\tool.exe" --version' } }, s.ctx())).decision, 'allow')
})

test('execute strips the run workspace spelling but still denies protected paths', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const forms = process.platform === 'win32'
    ? [s.workspaceRoot, s.workspaceRoot.replaceAll('\\', '/'), s.workspaceRoot.toUpperCase()]
    : [s.workspaceRoot]
  for (const form of forms) {
    const decision = await decidePermission({ toolKind: 'execute', rawInput: { command: `cd "${form}" && pnpm test` } }, s.ctx())
    assert.equal(decision.decision, 'allow', `expected allow for ${form}`)
  }
  const sqlite = await decidePermission({ toolKind: 'execute', rawInput: { command: `type "${join(s.dataRoot, 'lachesis.sqlite')}"` } }, s.ctx())
  assert.equal(sqlite.decision, 'deny')
  const mixed = await decidePermission({ toolKind: 'execute', rawInput: { command: `copy "${join(s.workspaceRoot, 'out.txt')}" "${join(s.protectedRoot, 'out.txt')}"` } }, s.ctx())
  assert.equal(mixed.decision, 'deny')
})

test('pathWithin is equal-or-descendant containment for the workspace guard', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  assert.equal(pathWithin(s.workspaceRoot, s.workspaceRoot), true)
  assert.equal(pathWithin(join(s.workspaceRoot, 'sub'), s.workspaceRoot), true)
  assert.equal(pathWithin(`${s.workspaceRoot}-sibling`, s.workspaceRoot), false)
  assert.equal(pathWithin(s.protectedRoot, s.workspaceRoot), false)
  // The claim-time workspacePath equals the project root, so the guard trips.
  assert.equal(pathWithin(s.protectedRoot, s.protectedRoot), true)
  if (process.platform === 'win32') {
    assert.equal(pathWithin(s.workspaceRoot.toUpperCase(), s.workspaceRoot), true)
  }
})

test('edit inside the workspace and to a not-yet-existing nested file are allowed', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const existing = join(s.workspaceRoot, 'src', 'a.ts')
  await mkdir(join(s.workspaceRoot, 'src'), { recursive: true })
  assert.equal((await decidePermission({ toolKind: 'edit', locations: [existing] }, s.ctx())).decision, 'allow')
  const fresh = join(s.workspaceRoot, 'new', 'deep', 'b.ts')
  assert.equal((await decidePermission({ toolKind: 'edit', locations: [fresh] }, s.ctx())).decision, 'allow')
  const inTmp = join(s.tmp, 'scratch.txt')
  assert.equal((await decidePermission({ toolKind: 'edit', locations: [inTmp] }, s.ctx())).decision, 'allow')
})

test('edit outside the writable roots is denied; relative paths resolve against the workspace', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const outside = join(s.outside, 'victim.txt')
  const decision = await decidePermission({ toolKind: 'delete', locations: [outside] }, s.ctx())
  assert.equal(decision.decision, 'deny')
  assert.match(decision.reason, /outside the workspace/)
  assert.equal((await decidePermission({ toolKind: 'edit', locations: ['rel', 'file.ts'] }, s.ctx())).decision, 'allow')
  const escape = await decidePermission({ toolKind: 'edit', locations: [join('..', '..', '..', 'outside', 'victim.txt')] }, s.ctx())
  assert.equal(escape.decision, 'deny')
})

test('edit through a junction inside the workspace pointing outside is denied', { skip: process.platform !== 'win32' }, async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const link = join(s.workspaceRoot, 'linked')
  await symlink(s.outside, link, 'junction')
  const decision = await decidePermission({ toolKind: 'edit', locations: [join(link, 'victim.txt')] }, s.ctx())
  assert.equal(decision.decision, 'deny')
  assert.match(decision.reason, /outside the workspace/)
})

test('read follows writable and read roots; no locations means the workspace default', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  assert.equal((await decidePermission({ toolKind: 'read', locations: [] }, s.ctx())).decision, 'allow')
  assert.equal((await decidePermission({ toolKind: 'read' }, s.ctx())).decision, 'allow')
  const denied = await decidePermission({ toolKind: 'read', locations: [join(s.outside, 'secrets.txt')] }, s.ctx())
  assert.equal(denied.decision, 'deny')
  assert.match(denied.reason, /outside the workspace/)
  const ctx = s.ctx()
  ctx.readRoots.push(s.outside)
  assert.equal((await decidePermission({ toolKind: 'search', locations: [join(s.outside, 'index')] }, ctx)).decision, 'allow')
})

test('unknown, missing or undecidable kinds escalate for manual and deny for bounded-unattended', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  assert.equal((await decidePermission({ toolKind: 'other' }, s.ctx())).decision, 'escalate')
  assert.equal((await decidePermission({ toolKind: 'other' }, s.ctx('bounded-unattended'))).decision, 'deny')
  assert.equal((await decidePermission({}, s.ctx())).decision, 'escalate')
  assert.equal((await decidePermission({ toolKind: 'teleport' }, s.ctx())).decision, 'escalate')
  assert.equal((await decidePermission({ toolKind: 'edit' }, s.ctx())).decision, 'escalate')
  assert.equal((await decidePermission({ toolKind: 'edit', locations: [] }, s.ctx())).decision, 'escalate')
})

test('a read-only ticket denies writes but still allows reads and executes', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const ctx = s.ctx('manual', true)
  for (const kind of ['edit', 'delete', 'move']) {
    assert.deepEqual(
      await decidePermission({ toolKind: kind, locations: [join(s.workspaceRoot, 'file.txt')] }, ctx),
      { decision: 'deny', reason: 'read-only ticket' },
    )
  }
  assert.equal((await decidePermission({ toolKind: 'read', locations: [join(s.workspaceRoot, 'file.txt')] }, ctx)).decision, 'allow')
  assert.equal((await decidePermission({ toolKind: 'execute', rawInput: { command: 'pnpm test' } }, ctx)).decision, 'allow')
  assert.equal((await decidePermission({ toolKind: 'think' }, ctx)).decision, 'allow')
})
