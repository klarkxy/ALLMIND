import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { commandText, decidePermission, pathWithin, type PermissionRuleContext } from '../src/permission-policy.ts'

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'allmind-policy-'))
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
  assert.equal((await decidePermission({ toolKind: 'fetch' }, s.ctx())).decision, 'deny')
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

test('complete streamed commands enforce the same publishing and protected-path rules as rawInput', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const inputs = [
    { command: 'pnpm test' },
    { command: 'git push origin main' },
    { command: ['pwsh', '-c', 'curl https://example.invalid'] },
    { cmd: `type "${s.protectedRoot}/secret.txt"` },
    { commandLine: 'npm publish' },
    { script: 'gh release create v1' },
  ]
  for (const input of inputs) {
    const raw = { toolKind: 'execute', title: 'Shell', rawInput: input }
    const streamed = { toolKind: 'execute', title: 'Shell', argumentsFromContent: input }
    assert.equal(commandText(streamed), commandText(raw))
    assert.deepEqual(await decidePermission(streamed, s.ctx()), await decidePermission(raw, s.ctx()))
  }
  assert.equal(commandText({
    rawInput: { command: 'git push origin main' }, argumentsFromContent: { command: 'pnpm test' },
  }), 'git push origin main', 'structured arguments remain authoritative')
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
  const sqlite = await decidePermission({ toolKind: 'execute', rawInput: { command: `type "${join(s.dataRoot, 'allmind.sqlite')}"` } }, s.ctx())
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

test('rawInput path evidence scopes a write without locations', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  // The Kimi-style case: no locations; the only evidence is in the tool input.
  const decision = await decidePermission(
    { toolKind: 'edit', rawInput: { path: 'out/result.json', content: '{"ok":true}' } }, s.ctx())
  assert.equal(decision.decision, 'allow')
  assert.equal(decision.reason, 'write inside the workspace')
  assert.equal(decision.target.kind, 'edit')
  assert.equal(decision.target.kindSource, 'client')
  assert.equal(decision.target.status, 'resolved')
  assert.equal(decision.target.paths[0]!.source, 'rawInput.path')
  assert.equal(decision.target.paths[0]!.relative, 'out/result.json')
  const ctx = s.ctx()
  ctx.ownedPaths = ['out/']
  const owned = await decidePermission(
    { toolKind: 'edit', rawInput: { path: 'out/result.json', content: 'x' } }, ctx)
  assert.equal(owned.decision, 'allow')
  assert.equal(owned.reason, 'write inside the workspace and owned paths')
})

test('argumentsFromContent path evidence scopes a write like rawInput', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  // Kimi Code: no locations, no rawInput — only the streamed argument JSON.
  const decision = await decidePermission(
    { toolKind: 'edit', argumentsFromContent: { path: 'deliverable/x.json', content: '{}' } }, s.ctx())
  assert.equal(decision.decision, 'allow')
  assert.equal(decision.reason, 'write inside the workspace')
  assert.equal(decision.target.paths[0]!.source, 'content.path')
  assert.equal(decision.target.paths[0]!.relative, 'deliverable/x.json')
  const ctx = s.ctx()
  ctx.ownedPaths = ['deliverable/x.json']
  const owned = await decidePermission(
    { toolKind: 'edit', argumentsFromContent: { path: 'deliverable/x.json', content: '{}' } }, ctx)
  assert.equal(owned.decision, 'allow')
  assert.equal(owned.reason, 'write inside the workspace and owned paths')
  const outside = await decidePermission(
    { toolKind: 'edit', argumentsFromContent: { path: 'other/b.txt', content: 'x' } }, ctx)
  assert.equal(outside.decision, 'escalate')
  assert.equal(outside.reason, 'write outside the ticket owned paths: other/b.txt')
  assert.equal(outside.target.paths[0]!.source, 'content.path')
  const unattended = await decidePermission(
    { toolKind: 'edit', argumentsFromContent: { path: 'other/b.txt', content: 'x' } },
    { ...ctx, attendance: 'bounded-unattended' })
  assert.equal(unattended.decision, 'deny')
})

test('diffPaths carry path evidence with the content.diff source', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const decision = await decidePermission({ toolKind: 'edit', diffPaths: ['deliverable/d.ts'] }, s.ctx())
  assert.equal(decision.decision, 'allow')
  assert.equal(decision.target.paths[0]!.source, 'content.diff')
  assert.equal(decision.target.paths[0]!.relative, 'deliverable/d.ts')
  const ctx = s.ctx()
  ctx.ownedPaths = ['src/']
  const outside = await decidePermission({ toolKind: 'edit', diffPaths: ['other/x.txt'] }, ctx)
  assert.equal(outside.decision, 'escalate')
  assert.equal(outside.reason, 'write outside the ticket owned paths: other/x.txt')
  assert.equal(outside.target.paths[0]!.source, 'content.diff')
})

test('kind inference consults argumentsFromContent when rawInput is absent', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const inferred = await decidePermission(
    { toolKind: 'other', argumentsFromContent: { path: 'out/r.json', content: 'x' } }, s.ctx())
  assert.equal(inferred.decision, 'allow')
  assert.equal(inferred.target.kind, 'edit')
  assert.equal(inferred.target.kindSource, 'inferred')
  // Structured rawInput still wins: content arguments are a fallback record.
  const both = await decidePermission(
    { toolKind: 'edit', rawInput: { path: 'src/a.ts', content: 'x' },
      argumentsFromContent: { path: 'ignored/b.ts' } }, s.ctx())
  assert.equal(both.decision, 'allow')
  assert.equal(both.target.paths.some((p) => p.source === 'rawInput.path'), true)
})

test('a relative rawInput path resolves against the workspace; absolute outside denies', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const inside = await decidePermission({ toolKind: 'delete', rawInput: { file_path: 'a/b/c.txt' } }, s.ctx())
  assert.equal(inside.decision, 'allow')
  assert.equal(inside.target.paths[0]!.resolved, join(s.workspaceRoot, 'a', 'b', 'c.txt'))
  const outside = await decidePermission(
    { toolKind: 'delete', rawInput: { file_path: join(s.outside, 'victim.txt') } }, s.ctx())
  assert.equal(outside.decision, 'deny')
  assert.match(outside.reason, /outside the workspace/)
})

test('no path evidence escalates under manual and denies under bounded-unattended', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const manual = await decidePermission({ toolKind: 'edit', rawInput: { content: 'x' } }, s.ctx())
  assert.equal(manual.decision, 'escalate')
  assert.equal(manual.reason, 'edit without a path cannot be scoped')
  assert.equal(manual.target.status, 'missing')
  const unattended = await decidePermission({ toolKind: 'edit', rawInput: { content: 'x' } }, s.ctx('bounded-unattended'))
  assert.equal(unattended.decision, 'deny')
})

test('locations and rawInput disagreement escalates with the conflict reason', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const decision = await decidePermission({
    toolKind: 'edit',
    locations: [join(s.workspaceRoot, 'one.txt')],
    rawInput: { path: 'two.txt', content: 'x' },
  }, s.ctx())
  assert.equal(decision.decision, 'escalate')
  assert.equal(decision.target.status, 'conflicting')
  assert.match(decision.reason ?? '', /different paths/)
  const agreement = await decidePermission({
    toolKind: 'edit',
    locations: [join(s.workspaceRoot, 'one.txt')],
    rawInput: { path: 'one.txt', content: 'x' },
  }, s.ctx())
  assert.equal(agreement.decision, 'allow')
})

test('readOnlyPaths deny, outside ownedPaths escalates or denies by attendance', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const ctx = s.ctx()
  ctx.readOnlyPaths = ['locked/']
  ctx.ownedPaths = ['src/']
  const readonly = await decidePermission({ toolKind: 'edit', rawInput: { path: 'locked/a.txt', content: 'x' } }, ctx)
  assert.equal(readonly.decision, 'deny')
  assert.equal(readonly.reason, 'write to a read-only path: locked/a.txt')
  const outside = await decidePermission({ toolKind: 'edit', rawInput: { path: 'other/b.txt', content: 'x' } }, ctx)
  assert.equal(outside.decision, 'escalate')
  assert.equal(outside.reason, 'write outside the ticket owned paths: other/b.txt')
  const denied = await decidePermission(
    { toolKind: 'edit', rawInput: { path: 'other/b.txt', content: 'x' } }, { ...ctx, attendance: 'bounded-unattended' })
  assert.equal(denied.decision, 'deny')
  const owned = await decidePermission({ toolKind: 'edit', rawInput: { path: 'src/c.txt', content: 'x' } }, ctx)
  assert.equal(owned.decision, 'allow')
  assert.equal(owned.reason, 'write inside the workspace and owned paths')
})

test('kind other with path and content infers edit; only a command stays undecidable', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const inferred = await decidePermission({ toolKind: 'other', rawInput: { path: 'out/r.json', content: 'x' } }, s.ctx())
  assert.equal(inferred.decision, 'allow')
  assert.equal(inferred.target.kind, 'edit')
  assert.equal(inferred.target.kindSource, 'inferred')
  const commandOnly = await decidePermission({ toolKind: 'other', rawInput: { command: 'pnpm test' } }, s.ctx())
  assert.equal(commandOnly.decision, 'escalate')
  assert.equal(commandOnly.target.kind, 'other')
  const undefinedKind = await decidePermission({ rawInput: { path: 'out/r.json', content: 'x' } }, s.ctx())
  assert.equal(undefinedKind.decision, 'allow')
  assert.equal(undefinedKind.target.kindSource, 'inferred')
})

test('a path embedded in the title is never mined as evidence', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const decision = await decidePermission(
    { toolKind: 'edit', title: `Write ${join(s.outside, 'victim.txt')}` }, s.ctx())
  assert.equal(decision.decision, 'escalate')
  assert.equal(decision.target.status, 'missing')
})

test('read uses rawInput paths when locations are missing', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  assert.equal((await decidePermission({ toolKind: 'read', rawInput: { path: 'src/a.ts' } }, s.ctx())).decision, 'allow')
  const denied = await decidePermission({ toolKind: 'read', rawInput: { path: join(s.outside, 'secrets.txt') } }, s.ctx())
  assert.equal(denied.decision, 'deny')
  assert.match(denied.reason, /outside the workspace/)
})

test('a read-only ticket denies writes but still allows reads and executes', async (t) => {
  const s = await setup()
  t.after(s.cleanup)
  const ctx = s.ctx('manual', true)
  for (const kind of ['edit', 'delete', 'move']) {
    const decision = await decidePermission({ toolKind: kind, locations: [join(s.workspaceRoot, 'file.txt')] }, ctx)
    assert.equal(decision.decision, 'deny')
    assert.equal(decision.reason, 'read-only ticket')
  }
  assert.equal((await decidePermission({ toolKind: 'read', locations: [join(s.workspaceRoot, 'file.txt')] }, ctx)).decision, 'allow')
  assert.equal((await decidePermission({ toolKind: 'execute', rawInput: { command: 'pnpm test' } }, ctx)).decision, 'allow')
  assert.equal((await decidePermission({ toolKind: 'think' }, ctx)).decision, 'allow')
})
