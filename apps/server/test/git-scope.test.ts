import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import type { Issue, Profile, Project } from '@allmind/contracts'
import type { DshAcpExecutor, RunHandle } from '@allmind/plugin-runtime-dsh'
import { Git, Workspace } from '@allmind/plugin-workspace'
import { AgentTools } from '../src/agent.ts'
import { AllmindApplication } from '../src/application.ts'

const agent = { kind: 'agent' as const, id: 'scope-test', projectIds: null, permissions: null }
class IdleExecutor implements DshAcpExecutor {
  executionPolicySupport() { return { supported: true, diagnostic: null } }
  async start(): Promise<RunHandle> { throw new Error('no worker should start') }
  async closeAll() {}
}

test('excluded directories retain target-branch tracked files at dispatch, plan and freeze', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'allmind-git-scope-'))
  const repo = join(root, 'target')
  await mkdir(repo)
  const git = new Git('git', repo)
  await git.run(['init', '-b', 'main'])
  await writeFile(join(repo, 'main.txt'), 'main\n')
  await git.run(['add', '--force', 'main.txt'])
  await git.run(['commit', '-m', 'main fixture'])
  await git.run(['checkout', '-b', 'managed'])
  for (const directory of ['vendor', 'dist', '.ssh']) {
    await mkdir(join(repo, directory))
    await writeFile(join(repo, directory, 'a.ts'), 'before\n')
    await git.run(['add', '--force', `${directory}/a.ts`])
  }
  await git.run(['commit', '-m', 'tracked fixture files'])
  await git.run(['checkout', 'main'])
  const app = await AllmindApplication.open(join(root, 'data'), new IdleExecutor())
  const tools = new AgentTools(app)
  try {
    const project = await tools.call('create_project', {
      requestId: 'git-project', name: 'Tracked scope', kind: 'git', rootPath: repo, targetBranch: 'managed',
    }, agent) as Project
    const profile = await tools.call('create_profile', {
      requestId: 'git-profile', name: 'Idle', harnessId: 'kimi-acp', modelId: '',
    }, agent) as Profile
    const issue = await tools.call('dispatch', {
      requestId: 'git-dispatch', project: project.id, title: 'Tracked files',
      description: 'Keep tracked output directories', profileId: profile.id,
      ownedPaths: ['vendor/a.ts', 'dist/a.ts'],
    }, agent) as { issueId: string }
    const version = app.domain.getIssue(issue.issueId).version
    const plan = await app.invoke('issue.plan', {
      issueId: issue.issueId, expectedIssueVersion: version, ownedPaths: ['vendor/', 'dist/a.ts'],
    }, { actor: agent, idempotencyKey: null }) as Issue
    assert.deepEqual(plan.ownedPaths, ['vendor/', 'dist/a.ts'])
    await assert.rejects(tools.call('dispatch', {
      requestId: 'git-untracked', project: project.id, title: 'Untracked',
      description: 'Must fail', profileId: profile.id, ownedPaths: ['vendor/new.ts'],
    }, agent), (error: unknown) => (error as { code?: string }).code === 'invalid_scope')
    await assert.rejects(app.invoke('issue.plan', {
      issueId: issue.issueId, expectedIssueVersion: plan.version, ownedPaths: ['vendor/new.ts'],
    }, { actor: agent, idempotencyKey: null }),
    (error: unknown) => (error as { code?: string }).code === 'invalid_scope')
    await assert.rejects(tools.call('dispatch', {
      requestId: 'git-sensitive', project: project.id, title: 'Sensitive',
      description: 'Must fail', profileId: profile.id, ownedPaths: ['.ssh/a.ts'],
    }, agent), (error: unknown) => (error as { code?: string }).code === 'invalid_scope')

    const workspace = await Workspace.create({ storeRoot: join(root, 'capture') })
    const run = await workspace.prepareRun({
      runId: 'tracked-run', kind: 'git', projectRoot: repo, targetBranch: 'managed',
    })
    assert.equal(await readFile(join(run.workspacePath, 'vendor', 'a.ts'), 'utf8'), 'before\n')
    await writeFile(join(run.workspacePath, 'vendor', 'a.ts'), 'after\n')
    await writeFile(join(run.workspacePath, 'dist', 'a.ts'), 'after dist\n')
    await writeFile(join(run.workspacePath, 'vendor', 'new.ts'), 'filtered new file\n')
    const frozen = await workspace.freezeDelivery({
      runId: 'tracked-run', deliveryId: 'tracked-delivery', worker: { rangeExited: true },
    })
    assert.deepEqual(frozen.files.map((file) => ({ path: file.path, kind: file.kind })), [
      { path: 'dist/a.ts', kind: 'modified' },
      { path: 'vendor/a.ts', kind: 'modified' },
    ])
    assert.equal(await git.text(['symbolic-ref', '--short', 'HEAD']), 'main', 'target checkout stays unchanged')
  } finally {
    await app.close()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('test root is outside temp')
    await rm(root, { recursive: true, force: true })
  }
})
