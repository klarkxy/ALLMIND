import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import type { Profile, Project, SchedulerSnapshot } from '@allmind/contracts'
import type { DshAcpExecutor, RunHandle } from '@allmind/plugin-runtime-dsh'
import { AgentTools } from '../src/agent.ts'
import { AllmindApplication } from '../src/application.ts'

const exec = promisify(execFile)

const browser = { kind: 'browser' as const, id: 'test-operator', projectIds: null, permissions: null }
const agent = { kind: 'agent' as const, id: 'local-agent', projectIds: null, permissions: null }
const worker = { kind: 'worker' as const, id: 'worker-fixture' }

const code = (error: unknown) => (error as { code?: string }).code

class IdleCli implements DshAcpExecutor {
  executionPolicySupport() { return { supported: true, diagnostic: null } }
  async checkReadiness() { return { ready: true, code: null, diagnostic: null } }
  async start(): Promise<RunHandle> { throw new Error('not used by these tests') }
  async closeAll() {}
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'allmind-mgmt-'))
  const target = join(root, 'target')
  await mkdir(target)
  const app = await AllmindApplication.open(join(root, 'data'), new IdleCli())
  const tools = new AgentTools(app)
  const close = async () => {
    await app.close()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Refusing to remove a non-temporary directory')
    await rm(root, { recursive: true, force: true })
  }
  return { app, tools, target, root, close }
}

async function git(args: string[], cwd: string) {
  const result = await exec('git', args, { cwd })
  return result.stdout.trim()
}

async function makeRepo(dir: string, branch = 'feature') {
  await mkdir(dir)
  await git(['init', '-b', 'main'], dir)
  await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init'], dir)
  await git(['branch', branch], dir)
}

async function makeProfile(app: AllmindApplication, requestId: string, name = 'Builder') {
  return await new AgentTools(app).call('create_profile', {
    requestId, name, harnessId: 'dsh-acp-0.1.7', providerRef: 'fake', modelId: 'fake-model',
  }, agent) as Profile
}

test('agent registers files and git projects through the tool surface', async () => {
  const s = await setup()
  try {
    const files = await s.tools.call('create_project', {
      requestId: 'cp-files', name: 'Files', kind: 'files', rootPath: s.target,
    }, agent) as Project
    assert.equal(files.version, 1)
    assert.equal(files.archivedAt, null)

    const repoDir = join(s.root, 'repo')
    await makeRepo(repoDir)
    const gitProject = await s.tools.call('create_project', {
      requestId: 'cp-git', name: 'Repo', kind: 'git', rootPath: repoDir, targetBranch: 'feature',
    }, agent) as Project
    assert.equal(gitProject.kind, 'git')
    assert.equal(gitProject.targetBranch, 'feature')

    const detail = await s.tools.call('get_project', { projectId: gitProject.id }, agent) as {
      project: Project; dispatch: { version: number; paused: boolean }; issueCounts: Record<string, number> }
    assert.equal(detail.project.id, gitProject.id)
    assert.equal(detail.dispatch.version, 1)
    assert.equal(detail.dispatch.paused, false)

    const listed = await s.tools.call('list_projects', {}, agent) as { items: Project[] }
    assert.equal(listed.items.length, 2)
    assert.ok(listed.items.every((item) => item.version === 1 && item.archivedAt === null))
  } finally { await s.close() }
})

test('inspect_project_target reports missing paths, overlap, non-repositories and missing branches', async () => {
  const s = await setup()
  try {
    await s.tools.call('create_project', {
      requestId: 'cp-base', name: 'Base', kind: 'files', rootPath: s.target,
    }, agent) as Project

    const missing = await s.tools.call('inspect_project_target', {
      rootPath: join(s.root, 'nowhere'), kind: 'files' }, agent) as { ok: boolean; problems: Array<{ code: string }> }
    assert.equal(missing.ok, false)
    assert.equal(missing.problems[0]?.code, 'path_missing')

    const relative = await s.tools.call('inspect_project_target', { rootPath: 'not/absolute', kind: 'files' }, agent) as {
      problems: Array<{ code: string }> }
    assert.equal(relative.problems[0]?.code, 'path_not_absolute')

    const overlap = await s.tools.call('inspect_project_target', {
      rootPath: join(s.target, 'sub'), kind: 'files' }, agent) as { problems: Array<{ code: string }>; overlaps: unknown[] }
    // sub does not exist yet: path_missing comes first
    assert.equal(overlap.problems[0]?.code, 'path_missing')
    await mkdir(join(s.target, 'sub'))
    const overlap2 = await s.tools.call('inspect_project_target', {
      rootPath: join(s.target, 'sub'), kind: 'files' }, agent) as { problems: Array<{ code: string }>; overlaps: Array<{ projectId: string }> }
    assert.equal(overlap2.problems[0]?.code, 'target_overlap')
    assert.equal(overlap2.overlaps.length, 1)

    const plain = join(s.root, 'plain')
    await mkdir(plain)
    const notRepo = await s.tools.call('inspect_project_target', { rootPath: plain, kind: 'git' }, agent) as {
      problems: Array<{ code: string }>; git: { isRepository: boolean } | null }
    assert.equal(notRepo.git?.isRepository, false)
    assert.ok(notRepo.problems.some((problem) => problem.code === 'not_git_repository'))

    const repoDir = join(s.root, 'repo')
    await makeRepo(repoDir)
    const missingBranch = await s.tools.call('inspect_project_target', {
      rootPath: repoDir, kind: 'git', targetBranch: 'no-such-branch' }, agent) as {
      problems: Array<{ code: string }>; git: { targetBranchExists: boolean | null } | null }
    assert.equal(missingBranch.git?.targetBranchExists, false)
    assert.ok(missingBranch.problems.some((problem) => problem.code === 'target_branch_missing'))

    const healthy = await s.tools.call('inspect_project_target', {
      rootPath: repoDir, kind: 'git', targetBranch: 'feature' }, agent) as {
      ok: boolean; git: { isRepository: boolean; currentBranch: string | null; branches: string[]; targetBranchExists: boolean | null } | null }
    assert.equal(healthy.ok, true)
    assert.equal(healthy.git?.isRepository, true)
    assert.equal(healthy.git?.currentBranch, 'main')
    assert.ok(healthy.git?.branches.includes('feature'))
    assert.equal(healthy.git?.targetBranchExists, true)
  } finally { await s.close() }
})

test('create_project replays a requestId and rejects a different body with the same key', async () => {
  const s = await setup()
  try {
    const input = { requestId: 'cp-replay', name: 'Replay', kind: 'files', rootPath: s.target }
    const first = await s.tools.call('create_project', input, agent) as Project
    const replay = await s.tools.call('create_project', input, agent) as Project
    assert.equal(replay.id, first.id)
    const conflict = await s.tools.call('create_project', { ...input, name: 'Different' }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(conflict, 'idempotency_conflict')
    assert.equal(s.app.domain.listProjects().items.length, 1)
    // A replay after the directory disappears still returns the stored result.
    await rm(s.target, { recursive: true })
    const afterDelete = await s.tools.call('create_project', input, agent) as Project
    assert.equal(afterDelete.id, first.id)
  } finally { await s.close() }
})

test('concurrent create_project calls with the same requestId replay instead of overlapping', async () => {
  const s = await setup()
  try {
    const input = { requestId: 'cp-race', name: 'Race', kind: 'files', rootPath: s.target }
    const [a, b] = await Promise.all([
      s.tools.call('create_project', input, agent),
      s.tools.call('create_project', input, agent),
    ]) as [Project, Project]
    assert.equal(a.id, b.id)
    assert.equal(s.app.domain.listProjects().items.length, 1)
    const conflict = await s.tools.call('create_project', { ...input, name: 'Different' }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(conflict, 'idempotency_conflict')
  } finally { await s.close() }
})

test('update_project enforces expectedVersion and refuses root changes while a run is live', async () => {
  const s = await setup()
  try {
    const project = await s.tools.call('create_project', {
      requestId: 'cp-upd', name: 'Upd', kind: 'files', rootPath: s.target,
    }, agent) as Project
    const profile = await makeProfile(s.app, 'pf-upd')

    const stale = await s.tools.call('update_project', {
      projectId: project.id, expectedVersion: 99, name: 'New name' }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(stale, 'version_conflict')

    const renamed = await s.tools.call('update_project', {
      projectId: project.id, expectedVersion: project.version, name: 'New name' }, agent) as Project
    assert.equal(renamed.name, 'New name')
    assert.equal(renamed.version, 2)

    const kindChange = await s.tools.call('update_project', {
      projectId: project.id, expectedVersion: renamed.version, kind: 'git' }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(kindChange, 'invalid_input')

    // A live run blocks a rootPath or targetBranch change.
    await s.tools.call('dispatch', {
      requestId: 'd-busy', project: project.id, title: 'Busy', description: 'Live work',
      profileId: profile.id }, agent)
    const claim = s.app.domain.claimReadyIssue(worker, { profileId: profile.id })
    assert.ok(claim)
    const otherDir = join(s.root, 'other')
    await mkdir(otherDir)
    const busy = await s.tools.call('update_project', {
      projectId: project.id, expectedVersion: renamed.version, rootPath: otherDir }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(busy, 'project_busy')

    s.app.domain.failRun(worker, claim.run.id, claim.generation, 'test cleanup')
    const moved = await s.tools.call('update_project', {
      projectId: project.id, expectedVersion: renamed.version, rootPath: otherDir }, agent) as Project
    assert.equal(moved.rootPath, await realpath(otherDir))
    assert.equal(moved.version, renamed.version + 1)
  } finally { await s.close() }
})

test('archive blocks new intake and dispatch decisions; unarchive restores them', async () => {
  const s = await setup()
  try {
    const project = await s.tools.call('create_project', {
      requestId: 'cp-arch', name: 'Arch', kind: 'files', rootPath: s.target,
    }, agent) as Project
    const profile = await makeProfile(s.app, 'pf-arch')
    await s.tools.call('dispatch', {
      requestId: 'd-arch-1', project: project.id, title: 'Queued', description: 'Waiting',
      profileId: profile.id }, agent)

    const archived = await s.tools.call('archive_project', {
      projectId: project.id, archived: true, expectedVersion: project.version }, agent) as Project
    assert.ok(archived.archivedAt)
    assert.equal(archived.version, project.version + 1)

    const denied = await s.tools.call('dispatch', {
      requestId: 'd-arch-2', project: project.id, title: 'Blocked', description: 'No intake',
      profileId: profile.id }, agent).then(() => null, (error: unknown) => code(error))
    assert.equal(denied, 'project_archived')

    const snapshot = await s.tools.call('get_scheduler', { projectId: project.id }, agent) as SchedulerSnapshot
    assert.ok(snapshot.decisions.some((decision) => decision.reason === 'archived'))
    assert.equal(s.app.domain.claimNextReadyIssue(worker), null)

    // Archiving refuses while work is live.
    const liveProject = await s.tools.call('create_project', {
      requestId: 'cp-live', name: 'Live', kind: 'files', rootPath: join(s.root, 'live') }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(liveProject, 'invalid_path')
    const liveDir = join(s.root, 'live')
    await mkdir(liveDir)
    const live = await s.tools.call('create_project', {
      requestId: 'cp-live', name: 'Live', kind: 'files', rootPath: liveDir }, agent) as Project
    await s.tools.call('dispatch', {
      requestId: 'd-live', project: live.id, title: 'Live', description: 'Running',
      profileId: profile.id }, agent)
    const claim = s.app.domain.claimReadyIssue(worker, { profileId: profile.id })
    assert.ok(claim)
    const refused = await s.tools.call('archive_project', {
      projectId: live.id, archived: true, expectedVersion: live.version }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(refused, 'project_busy')
    s.app.domain.failRun(worker, claim.run.id, claim.generation, 'cleanup')

    const restored = await s.tools.call('archive_project', {
      projectId: project.id, archived: false, expectedVersion: archived.version }, agent) as Project
    assert.equal(restored.archivedAt, null)
    const dispatched = await s.tools.call('dispatch', {
      requestId: 'd-arch-3', project: project.id, title: 'Again', description: 'Restored',
      profileId: profile.id }, agent) as { issueId: string }
    assert.ok(dispatched.issueId)
    assert.ok(s.app.domain.claimReadyIssue(worker, { profileId: profile.id }))
  } finally { await s.close() }
})

test('create_profile and copy_profile are idempotent under their requestId', async () => {
  const s = await setup()
  try {
    const input = { requestId: 'pf-1', name: 'Builder', harnessId: 'codex-cli', modelId: '', reasoningEffort: null,
      command: ['codex', 'exec'], maxAccessMode: 'workspace-write' }
    const first = await s.tools.call('create_profile', input, agent) as Profile
    assert.equal(first.version, 1)
    assert.equal(first.revision, 1)
    assert.deepEqual(JSON.parse(first.configJson).command, ['codex', 'exec'])
    const replay = await s.tools.call('create_profile', input, agent) as Profile
    assert.equal(replay.id, first.id)
    const conflict = await s.tools.call('create_profile', { ...input, name: 'Other' }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(conflict, 'idempotency_conflict')

    const copy = await s.tools.call('copy_profile', { requestId: 'copy-1', profileId: first.id, name: 'Copy' }, agent) as Profile
    assert.equal(copy.name, 'Copy')
    assert.equal(copy.modelId, first.modelId)
    assert.equal(copy.revision, 1)
    const copyReplay = await s.tools.call('copy_profile', { requestId: 'copy-1', profileId: first.id, name: 'Copy' }, agent) as Profile
    assert.equal(copyReplay.id, copy.id)
    const copyConflict = await s.tools.call('copy_profile', { requestId: 'copy-1', profileId: first.id, name: 'Renamed copy' }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(copyConflict, 'idempotency_conflict')
    assert.equal(s.app.domain.listProfiles().items.length, 2)
  } finally { await s.close() }
})

test('update_profile uses row version; name-only edits keep the bound revision', async () => {
  const s = await setup()
  try {
    const profile = await makeProfile(s.app, 'pf-ver')
    const [a, b] = await Promise.allSettled([
      s.tools.call('update_profile', { profileId: profile.id, expectedVersion: profile.version, name: 'One' }, agent),
      s.tools.call('update_profile', { profileId: profile.id, expectedVersion: profile.version, name: 'Two' }, agent),
    ])
    const outcomes = [a, b].map((outcome) => outcome.status === 'fulfilled' ? 'ok' : code(outcome.reason))
    assert.deepEqual(outcomes.sort(), ['ok', 'version_conflict'])

    const winner = a.status === 'fulfilled' ? a.value as Profile : b.value as Profile
    assert.equal(winner.revision, 1)
    assert.equal(winner.version, 2)
    assert.equal(s.app.domain.listProfileRevisions(profile.id).length, 1)

    const changed = await s.tools.call('update_profile', {
      profileId: profile.id, expectedVersion: winner.version, modelId: 'v4' }, agent) as Profile
    assert.equal(changed.revision, 2)
    assert.equal(changed.version, 3)
    assert.equal(s.app.domain.listProfileRevisions(profile.id).length, 2)
  } finally { await s.close() }
})

test('a claimed run keeps its frozen revision; later claims see the new one; disabling stops claims', async () => {
  const s = await setup()
  try {
    const project = await s.tools.call('create_project', {
      requestId: 'cp-rev', name: 'Rev', kind: 'files', rootPath: s.target,
    }, agent) as Project
    const profile = await makeProfile(s.app, 'pf-rev')
    await s.tools.call('dispatch', {
      requestId: 'd-rev-1', project: project.id, title: 'First', description: 'Old revision',
      profileId: profile.id }, agent)
    await s.tools.call('dispatch', {
      requestId: 'd-rev-2', project: project.id, title: 'Second', description: 'New revision',
      profileId: profile.id }, agent)

    const oldClaim = s.app.domain.claimReadyIssue(worker, { profileId: profile.id })
    assert.ok(oldClaim)
    assert.equal(oldClaim.run.profileRevision, 1)

    const updated = await s.tools.call('update_profile', {
      profileId: profile.id, expectedVersion: profile.version, modelId: 'v5' }, agent) as Profile
    assert.equal(updated.revision, 2)

    const newClaim = s.app.domain.claimReadyIssue(worker, { profileId: profile.id })
    assert.ok(newClaim)
    assert.equal(newClaim.run.profileRevision, 2)
    assert.equal(s.app.domain.getRun(oldClaim.run.id).run.profileRevision, 1)
    s.app.domain.failRun(worker, oldClaim.run.id, oldClaim.generation, 'cleanup')
    s.app.domain.failRun(worker, newClaim.run.id, newClaim.generation, 'cleanup')

    // A disabled profile yields no new claims; the scheduler claims the auto
    // issue on a still-enabled profile instead.
    const free = await makeProfile(s.app, 'pf-free', 'Free')
    await s.tools.call('dispatch', {
      requestId: 'd-free', project: project.id, title: 'Auto work', description: 'No required profile' }, agent)
    const disabled = await s.tools.call('update_profile', {
      profileId: free.id, expectedVersion: free.version, disabled: true }, agent) as Profile
    assert.equal(disabled.disabled, true)
    assert.throws(
      () => s.app.domain.claimReadyIssue(worker, { profileId: free.id }),
      (error: unknown) => code(error) === 'conflict',
    )
    const fallback = s.app.domain.claimNextReadyIssue(worker)
    assert.ok(fallback)
    assert.notEqual(fallback.run.profileId, free.id)
    s.app.domain.failRun(worker, fallback.run.id, fallback.generation, 'cleanup')
  } finally { await s.close() }
})

test('update_scheduler merges patch fields, deletes null entries, enforces version and keeps live runs', async () => {
  const s = await setup()
  try {
    const project = await s.tools.call('create_project', {
      requestId: 'cp-sched', name: 'Sched', kind: 'files', rootPath: s.target,
    }, agent) as Project
    const profile = await makeProfile(s.app, 'pf-sched')
    for (const n of ['one', 'two']) {
      await s.tools.call('dispatch', {
        requestId: `d-${n}`, project: project.id, title: n, description: 'work', profileId: profile.id }, agent)
    }
    const claim1 = s.app.domain.claimReadyIssue(worker, { profileId: profile.id })
    const claim2 = s.app.domain.claimReadyIssue(worker, { profileId: profile.id })
    assert.ok(claim1 && claim2)

    const before = await s.tools.call('get_scheduler', {}, agent) as SchedulerSnapshot
    const merged = await s.tools.call('update_scheduler', {
      expectedVersion: before.settings.version,
      profileLimits: { [profile.id]: 5 },
      providerLimits: { fake: 3 },
    }, agent) as { version: number; globalMaxActive: number; profileLimits: Record<string, number>; providerLimits: Record<string, number> }
    assert.equal(merged.globalMaxActive, before.settings.globalMaxActive)
    assert.equal(merged.profileLimits[profile.id], 5)
    assert.equal(merged.providerLimits['fake'], 3)

    const deleted = await s.tools.call('update_scheduler', {
      expectedVersion: merged.version, providerLimits: { fake: null },
    }, agent) as typeof merged
    assert.equal(deleted.providerLimits['fake'], undefined)
    assert.equal(deleted.profileLimits[profile.id], 5)

    const stale = await s.tools.call('update_scheduler', { expectedVersion: merged.version, globalMaxActive: 2 }, agent)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(stale, 'version_conflict')

    // Lowering the cap below the active count gates new claims but never cancels.
    const lowered = await s.tools.call('update_scheduler', { expectedVersion: deleted.version, globalMaxActive: 1 }, agent) as typeof merged
    assert.equal(lowered.globalMaxActive, 1)
    assert.equal(s.app.domain.claimReadyIssue(worker, { profileId: profile.id }), null)
    for (const claim of [claim1, claim2]) {
      assert.ok(['starting', 'running', 'needs_input'].includes(s.app.domain.getRun(claim.run.id).run.status))
    }
    s.app.domain.failRun(worker, claim1.run.id, claim1.generation, 'cleanup')
    s.app.domain.failRun(worker, claim2.run.id, claim2.generation, 'cleanup')
  } finally { await s.close() }
})

test('scoped and worker tokens are denied management; scoped reads stay in scope; browser and agent manage', async () => {
  const s = await setup()
  try {
    const project = await s.tools.call('create_project', {
      requestId: 'cp-scope', name: 'Scoped', kind: 'files', rootPath: s.target,
    }, browser) as Project
    const otherDir = join(s.root, 'other')
    await mkdir(otherDir)
    const other = await s.tools.call('create_project', {
      requestId: 'cp-other', name: 'Other', kind: 'files', rootPath: otherDir,
    }, browser) as Project
    const profile = await makeProfile(s.app, 'pf-scope')
    const scheduler = await s.tools.call('get_scheduler', {}, agent) as SchedulerSnapshot

    const scoped = { kind: 'token' as const, id: 'scoped-token', projectIds: [project.id], permissions: ['*'] }
    const workerToken = { kind: 'token' as const, id: 'run-token', projectIds: [project.id],
      permissions: ['issue.read', 'delivery.read', 'run.read'] }

    const management: Array<[string, Record<string, unknown>]> = [
      ['create_project', { requestId: 'x1', name: 'Nope', kind: 'files', rootPath: join(s.root, 'nope') }],
      ['create_profile', { requestId: 'x2', name: 'Nope', harnessId: 'codex-cli' }],
      ['update_profile', { profileId: profile.id, expectedVersion: profile.version, name: 'Nope' }],
      ['copy_profile', { requestId: 'x3', profileId: profile.id, name: 'Nope' }],
      ['update_scheduler', { expectedVersion: scheduler.settings.version, globalMaxActive: 2 }],
      ['update_project', { projectId: project.id, expectedVersion: project.version, name: 'Nope' }],
      ['archive_project', { projectId: project.id, archived: true, expectedVersion: project.version }],
      ['inspect_project_target', { rootPath: join(s.root, 'anywhere') }],
      ['list_executors', {}],
      ['probe_executor', { harnessId: 'kimi-acp' }],
      ['check_profile', { profileId: profile.id }],
    ]
    for (const [tool, input] of management) {
      for (const actor of [scoped, workerToken]) {
        const denied = await s.tools.call(tool, input, actor).then(() => null, (error: unknown) => code(error))
        assert.equal(denied, 'permission_denied', `${tool} must reject ${actor.id}`)
      }
    }

    // Scoped reads stay inside the token's project list.
    const mine = await s.tools.call('get_project', { projectId: project.id }, scoped) as { project: Project }
    assert.equal(mine.project.id, project.id)
    const foreign = await s.tools.call('get_project', { projectId: other.id }, scoped)
      .then(() => null, (error: unknown) => code(error))
    assert.equal(foreign, 'project_denied')
    const listed = await s.tools.call('list_projects', {}, scoped) as { items: Project[] }
    assert.deepEqual(listed.items.map((item) => item.id), [project.id])
    const capabilities = await s.app.invoke('profile.capabilities', { providerRef: 'p', modelId: 'm' },
      { actor: scoped, idempotencyKey: null }).then(() => null, (error: unknown) => code(error))
    assert.equal(capabilities, 'permission_denied')

    // The local operator and the local main agent both manage.
    const byBrowser = await s.app.invoke('profile.create', { name: 'Browser', avatarPresetId: 'default',
      providerRef: 'fake', modelId: 'm', reasoningEffort: null }, { actor: browser, idempotencyKey: null }) as Profile
    assert.equal(byBrowser.name, 'Browser')
    const byAgent = await s.tools.call('update_scheduler', {
      expectedVersion: scheduler.settings.version, globalMaxActive: 6 }, agent) as { globalMaxActive: number }
    assert.equal(byAgent.globalMaxActive, 6)
  } finally { await s.close() }
})
