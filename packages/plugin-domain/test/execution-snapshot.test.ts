import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { sha256Json } from '../src/util.ts'
import { openDomain } from '../src/index.ts'
import { delivery, idem, issueInput, openTemp, operator, profileInput, projectInput, workerA } from './helpers.ts'

test('claim freezes full configuration and input binds once independently of later Profile edits', (t) => {
  const { domain } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, profileInput())
  const input = { ...issueInput(project.id, profile.id, 'Analyze'), accessMode: 'read-only' as const,
    attendance: 'bounded-unattended' as const }
  const issue = domain.createIssue(operator, input, idem(input))
  const claim = domain.claimNextReadyIssue(workerA)!
  assert.equal(claim.issue.id, issue.id)
  const snapshot = claim.run.executionSnapshot!
  assert.equal(snapshot.accessMode, 'read-only')
  assert.equal(snapshot.config.modelId, 'v3')
  assert.equal(snapshot.boundaryMode, 'native-tools')
  domain.updateProfile(operator, profile.id, { modelId: 'new-model' }, { revision: profile.revision })
  assert.deepEqual(domain.getRun(claim.run.id).run.executionSnapshot, snapshot)
  const binding = { executionSnapshotDigest: sha256Json(snapshot), baseRef: 'files:baseline',
    materializedDigest: 'a'.repeat(64), captureGuarantee: 'captured-bytes' as const, boundAt: new Date().toISOString() }
  assert.throws(() => domain.bindRunInput(workerA, claim.run.id, claim.generation,
    { ...binding, executionSnapshotDigest: 'b'.repeat(64) }), /snapshot/)
  domain.bindRunInput(workerA, claim.run.id, claim.generation, binding)
  assert.throws(() => domain.bindRunInput(workerA, claim.run.id, claim.generation, binding), /already bound/)
  assert.deepEqual(domain.getRun(claim.run.id).run.inputBinding, binding)
  assert.equal(domain.listProfileRevisions(profile.id)[0]!.harnessId, profile.harnessId)
  assert.equal(domain.listProfileRevisions(profile.id)[0]!.configJson, profile.configJson)
  domain.markRunRunning(workerA, claim.run.id, claim.generation)
  assert.throws(() => domain.completeRun(workerA, claim.run.id, claim.generation, delivery()), /Read-only/)
  const report = domain.completeRun(workerA, claim.run.id, claim.generation, { ...delivery(), files: [] })
  assert.deepEqual(report.files, [])
})

test('legacy defaults remain manual write; unsupported harness and Profile ceilings do not dispatch', (t) => {
  const { domain } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, { ...profileInput(), configJson: JSON.stringify({ maxAccessMode: 'read-only' }) })
  const input = issueInput(project.id, profile.id, 'Write')
  const issue = domain.createIssue(operator, input, idem(input))
  assert.equal(issue.accessMode, 'workspace-write')
  assert.equal(issue.attendance, 'manual')
  assert.equal(domain.getDispatchDecision(issue.id).reason, 'profile_unavailable')
  assert.equal(domain.claimNextReadyIssue(workerA), null)
  const foreign = domain.createProfile(operator, { ...profileInput('Other'), harnessId: 'codex', configJson: '{}' })
  const second = { ...input, title: 'Other executor', dispatch: { mode: 'require' as const, profileId: foreign.id } }
  const other = domain.createIssue(operator, second, idem(second))
  assert.equal(domain.getDispatchDecision(other.id).reason, 'profile_unavailable')
  assert.equal(domain.claimNextReadyIssue(workerA), null)
})

test('invalid execution policy and secret or unknown DSH configuration fail before persistence', (t) => {
  const { domain } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, profileInput())
  const input = { ...issueInput(project.id, profile.id, 'Invalid'), accessMode: 'unsafe' as never }
  assert.throws(() => domain.createIssue(operator, input, idem(input)), /accessMode/)
  for (const config of [{ apiKey: 'test-only-value' }, { args: ['--unsafe'] }]) {
    assert.throws(() => domain.createProfile(operator, { ...profileInput(), configJson: JSON.stringify(config) }), /configuration field/)
  }
  assert.equal(domain.listIssues().items.length, 0)
  // boundaryMode is no longer a configurable profile field at all.
  for (const config of [{ boundaryMode: 'native-tools' }, { boundaryMode: 'unsafe' },
    { boundaryMode: ['native-tools'] }, { boundaryMode: null }, { boundaryMode: {} }]) {
    assert.throws(() => domain.createProfile(operator, { ...profileInput(), configJson: JSON.stringify(config) }), /configuration field/)
  }
  for (const config of [{ maxAccessMode: ['read-only'] }, { maxAttendance: ['manual'] }]) {
    assert.throws(() => domain.createProfile(operator, { ...profileInput(), configJson: JSON.stringify(config) }), /Invalid Profile/)
  }
})

test('DSH snapshots freeze native-tools and boundaryMode cannot be reintroduced', (t) => {
  const { domain } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, profileInput())
  // Read-only is now a rule-level guard: it claims with a native-tools snapshot.
  const readOnlyInput = { ...issueInput(project.id, profile.id, 'Inspect'), accessMode: 'read-only' as const }
  domain.createIssue(operator, readOnlyInput, idem(readOnlyInput))
  const claim = domain.claimNextReadyIssue(workerA)!
  assert.equal(claim.run.executionSnapshot!.boundaryMode, 'native-tools')
  assert.equal(claim.run.executionSnapshot!.accessMode, 'read-only')
  assert.throws(
    () => domain.updateProfile(operator, profile.id, { configJson: JSON.stringify({ boundaryMode: 'native-tools' }) }, { revision: profile.revision }),
    /configuration field/,
  )
  assert.equal(domain.getRun(claim.run.id).run.executionSnapshot!.boundaryMode, 'native-tools')
  assert.equal(domain.getProjectDispatchState(project.id).environmentBlock, null)
})

test('full isolation is rejected on create and plan update; a stored full issue reports its dispatch detail', (t) => {
  const { domain, databasePath } = openTemp(t, false)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, profileInput())
  const fullInput = { ...issueInput(project.id, profile.id, 'Full'), isolationRequirement: 'full' as never }
  assert.throws(() => domain.createIssue(operator, fullInput, idem(fullInput)), /no longer supported/)
  const input = issueInput(project.id, profile.id, 'Write')
  const issue = domain.createIssue(operator, input, idem(input))
  assert.throws(
    () => domain.updateIssuePlan(operator, issue.id, { expectedIssueVersion: issue.version, isolationRequirement: 'full' as never }),
    /no longer supported/,
  )
  // A value persisted before the upgrade is never rewritten; dispatch reports
  // it as unavailable instead.
  domain.close()
  const raw = new DatabaseSync(databasePath)
  raw.prepare(`UPDATE issues SET isolation_requirement = 'full' WHERE id = ?`).run(issue.id)
  raw.close()
  const reopened = openDomain({ databasePath, recoverInterrupted: false })
  t.after(() => reopened.close())
  const decision = reopened.getDispatchDecision(issue.id)
  assert.equal(decision.reason, 'profile_unavailable')
  assert.match(decision.detail, /full isolation is no longer supported; cancel or re-create this issue/)
  assert.deepEqual(reopened.listRuns(issue.id), [])
  assert.equal(reopened.getIssue(issue.id).isolationRequirement, 'full')
})

test('unsupported isolation waits without a Run and does not block a supported issue', (t) => {
  const { domain } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, profileInput())
  domain.setExecutionPolicySupport((policy) => policy.requireFull ? 'Backend is partial' : null)
  const readonlyInput = { ...issueInput(project.id, profile.id, 'Inspect'), accessMode: 'read-only' as const }
  const readonlyIssue = domain.createIssue(operator, readonlyInput, idem(readonlyInput))
  const writeInput = issueInput(project.id, profile.id, 'Write')
  const writeIssue = domain.createIssue(operator, writeInput, idem(writeInput))
  // Read-only is supported everywhere, so both issues are claimable.
  assert.equal(domain.getDispatchDecision(readonlyIssue.id).reason, 'ready')
  const claimed = [domain.claimNextReadyIssue(workerA)!.issue.id, domain.claimNextReadyIssue(workerA)!.issue.id]
  assert.deepEqual(new Set(claimed), new Set([readonlyIssue.id, writeIssue.id]))
  assert.equal(domain.getProjectDispatchState(project.id).environmentBlock, null)
})

test('storage policy survives reopening and rejects incomplete or unsafe values', (t) => {
  const { domain, databasePath } = openTemp(t, false)
  assert.equal(domain.getStoragePolicy(), null)
  const policy = { maxManagedBytes: 1000000, minFreeBytes: 1000, defaultRunReserveBytes: 10000,
    artifactPublishReserveBytes: 2000, maxCacheBytes: 0, executionRetentionHours: 0, checkpointRetentionDays: null }
  domain.saveStoragePolicy(operator, policy)
  assert.throws(() => domain.saveStoragePolicy(operator, { ...policy, minFreeBytes: -1 }), /minFreeBytes/)
  assert.throws(() => domain.saveStoragePolicy(operator, { ...policy, apiKey: 'not-a-secret' } as typeof policy), /storage policy/)
  domain.close()
  const reopened = openDomain({ databasePath, recoverInterrupted: false })
  t.after(() => reopened.close())
  assert.deepEqual(reopened.getStoragePolicy(), policy)
})
