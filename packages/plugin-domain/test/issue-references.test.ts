import assert from 'node:assert/strict'
import { test } from 'node:test'
import { delivery, idem, issueInput, openTemp, operator, projectInput, seedBasic, workerA } from './helpers.ts'

test('references pin a delivery once, survive rework, and do not block execution', (t) => {
  const { domain } = openTemp(t)
  const { project, profile, issue } = seedBasic(domain)
  const run = domain.claimReadyIssue(workerA, { profileId: profile.id })!
  domain.markRunRunning(workerA, run.run.id, run.generation)
  const first = domain.completeRun(workerA, run.run.id, run.generation, delivery())
  const input = { ...issueInput(project.id, profile.id, 'follow-up'), relatedIssues: [{ issueId: issue.id }] }
  const next = domain.createIssue(operator, input, idem(input))
  assert.equal(next.status, 'queued')
  assert.deepEqual(next.dependsOn, [])
  assert.deepEqual(next.relatedIssues, [{ issueId: issue.id, deliveryId: first.id }])
  domain.reworkIssue(operator, issue.id, first.id, 'Revise', domain.getIssue(issue.id).version)
  assert.deepEqual(domain.getIssue(next.id).relatedIssues, next.relatedIssues)
  const explicit = { ...input, relatedIssues: [{ issueId: issue.id, deliveryId: null }] }
  assert.deepEqual(domain.createIssue(operator, explicit, idem(explicit)).relatedIssues, [{ issueId: issue.id, deliveryId: null }])
  const page = domain.listIssues({ projectId: project.id, query: 'src/a.ts', limit: 1 })
  assert.deepEqual(page.items.map((item) => item.id), [issue.id])
  assert.deepEqual(domain.listIssues({ projectId: project.id, query: '%' }).items, [])
})

test('reference validation rejects cross-project, mismatched delivery and excessive links', (t) => {
  const { domain } = openTemp(t)
  const { project, profile, issue } = seedBasic(domain)
  const other = domain.createProject(operator, { ...projectInput('Other'), rootPath: 'C:/other' })
  const cross = { ...issueInput(other.id, profile.id, 'bad'), relatedIssues: [{ issueId: issue.id }] }
  assert.throws(() => domain.createIssue(operator, cross, idem(cross)), /same project/)
  const run = domain.claimReadyIssue(workerA, { profileId: profile.id })!
  domain.markRunRunning(workerA, run.run.id, run.generation)
  const result = domain.completeRun(workerA, run.run.id, run.generation, delivery())
  const second = domain.createIssue(operator, issueInput(project.id, profile.id, 'second'), idem('second'))
  const mismatched = { ...issueInput(project.id, profile.id, 'bad'), relatedIssues: [{ issueId: second.id, deliveryId: result.id }] }
  assert.throws(() => domain.createIssue(operator, mismatched, idem(mismatched)), /does not belong/)
  const many = { ...mismatched, relatedIssues: Array.from({ length: 21 }, () => ({ issueId: issue.id })) }
  assert.throws(() => domain.createIssue(operator, many, idem(many)), /at most 20/)
})
