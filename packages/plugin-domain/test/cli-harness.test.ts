import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HARNESSES, DEFAULT_HARNESS_ID } from '../../contracts/src/index.ts'
import { openTemp, operator, profileInput, projectInput, issueInput, idem, workerA } from './helpers.ts'

test('every built-in CLI dispatches with frozen defaults and its own capacity identity', (t) => {
  const { domain } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  domain.updateSchedulerSettings(operator, { ...domain.getSchedulerSettings(), expectedVersion: domain.getSchedulerSettings().version, globalMaxActive: 20 })
  for (const harness of HARNESSES.filter((item) => item.id !== DEFAULT_HARNESS_ID)) {
    const profile = domain.createProfile(operator, { ...profileInput(harness.name), harnessId: harness.id, providerRef: '', modelId: '', configJson: '{}' })
    assert.equal(profile.providerRef, harness.agent)
    assert.equal(profile.modelId, '')
    const input = { ...issueInput(project.id, profile.id, harness.name), attendance: 'bounded-unattended' as const }
    const issue = domain.createIssue(operator, input, idem(input))
    const claim = domain.claimNextReadyIssue(workerA)!
    assert.equal(claim.issue.id, issue.id)
    const snapshot = claim.run.executionSnapshot!
    assert.equal(snapshot.harnessId, harness.id)
    assert.equal(snapshot.adapterVersion, '1')
    assert.equal(snapshot.boundaryMode, 'trusted-host')
    assert.equal(snapshot.capacityKey, harness.agent)
    assert.deepEqual(snapshot.config.command, harness.command)
    domain.updateProfile(operator, profile.id, { modelId: 'later-choice' }, { revision: profile.revision })
    assert.deepEqual(domain.getRun(claim.run.id).run.executionSnapshot, snapshot)
  }
})

test('a read-only CLI issue runs trusted-host while an incompatible attendance stays queued', (t) => {
  const { domain } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, { ...profileInput(), harnessId: 'codex-cli', modelId: '', configJson: '{}' })
  // Read-only is a rule-level guard, so a CLI profile can dispatch it.
  const readOnly = { ...issueInput(project.id, profile.id, 'Inspect'), accessMode: 'read-only' as const, attendance: 'bounded-unattended' as const }
  const readOnlyIssue = domain.createIssue(operator, readOnly, idem(readOnly))
  const claim = domain.claimNextReadyIssue(workerA)!
  assert.equal(claim.issue.id, readOnlyIssue.id)
  assert.equal(claim.run.executionSnapshot!.boundaryMode, 'trusted-host')
  assert.equal(claim.run.executionSnapshot!.accessMode, 'read-only')
  const agy = domain.createProfile(operator, { ...profileInput(), harnessId: 'antigravity-cli', modelId: '', configJson: '{}' })
  const manual = issueInput(project.id, agy.id, 'Manual')
  const manualIssue = domain.createIssue(operator, manual, idem(manual))
  assert.equal(domain.getDispatchDecision(manualIssue.id).reason, 'profile_unavailable')
  const compatible = { ...issueInput(project.id, profile.id, 'Compatible'), attendance: 'bounded-unattended' as const }
  const issue = domain.createIssue(operator, compatible, idem(compatible))
  assert.equal(domain.claimNextReadyIssue(workerA)?.issue.id, issue.id)
})

test('CLI profiles reject secrets and unsupported explicit effort before persistence', (t) => {
  const { domain } = openTemp(t)
  for (const config of [{ apiKey: 'secret' }, { command: ['codex', '--api-key=secret'] }, { command: ['codex', 'line\nbreak'] }, { boundaryMode: 'native-tools' }]) {
    assert.throws(() => domain.createProfile(operator, { ...profileInput(), harnessId: 'codex-cli', configJson: JSON.stringify(config) }))
  }
  assert.throws(() => domain.createProfile(operator, { ...profileInput(), harnessId: 'devin-acp', reasoningEffort: 'high', configJson: '{}' }), /effort/)
  assert.throws(() => domain.createProfile(operator, { ...profileInput(), harnessId: 'antigravity-cli', reasoningEffort: 'impossible', configJson: '{}' }), /effort/)
  assert.equal(domain.listProfiles().items.length, 0)
})
