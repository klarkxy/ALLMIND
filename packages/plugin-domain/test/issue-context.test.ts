import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Issue } from '../../contracts/src/index.ts'
import { DomainError, ErrorCode } from '../src/errors.ts'
import { buildIssueContext } from '../src/issue-context.ts'
import type { DomainService } from '../src/service.ts'
import type { PendingQuestion } from '../src/types.ts'
import {
  delivery,
  idem,
  issueInput,
  openTemp,
  operator,
  seedBasic,
  workerA,
} from './helpers.ts'

test('context keeps delivered comments, every run message, and answered question wording', (t) => {
  const { domain } = openTemp(t)
  const { profile, issue } = seedBasic(domain)
  const kept = domain.addIssueComment(operator, issue.id, 'keep this after delivery', idem({ text: 'keep' }))
  domain.markCommentDelivered(kept.id)
  const claim = domain.claimReadyIssue(workerA, { profileId: profile.id, baseRef: 'files:baseline-1' })
  assert.ok(claim)
  const message = domain.addRunMessage(workerA, claim.run.id, 'first run said this')
  domain.markRunMessageDelivered(message.id)
  const question = domain.askQuestion(workerA, claim.run.id, claim.generation, [{
    id: 'optionId',
    text: '允许执行（shell）：list files？\n路径：src/a.ts',
    options: ['allow-once', 'reject-once'],
    optionLabels: { 'allow-once': 'Allow once', 'reject-once': 'Reject once' },
    required: true,
  }])
  domain.answerQuestion(operator, claim.run.id, question.id, { optionId: 'allow-once' })
  const delivered = domain.completeRun(workerA, claim.run.id, claim.generation, {
    ...delivery('sha-context'),
    evidence: [{ kind: 'lifecycle', label: 'prompt_ended', outcome: 'passed', detail: 'exit 0' }],
  })

  const context = buildIssueContext(domain, issue.id)
  assert.equal(context.issue.id, issue.id)
  assert.equal(context.issue.projectId, issue.projectId)
  assert.deepEqual(context.issue.acceptanceCriteria, ['works'])
  assert.equal(context.delivery?.id, delivered.id)
  assert.equal(context.delivery?.runId, claim.run.id)
  assert.equal(context.delivery?.manifestSha256, 'sha-context')
  assert.equal(context.delivery?.baseRef, 'files:baseline-1')
  assert.equal(context.delivery?.accepted, false)
  assert.equal(context.delivery?.applied, null)
  assert.deepEqual(context.delivery?.evidence, delivered.evidence)
  assert.equal(context.history.filter((entry) => entry.kind === 'comment').length, 1)
  const comment = context.history.find((entry) => entry.id === kept.id)
  assert.equal(comment?.text, 'keep this after delivery')
  assert.equal(comment?.runId, null)
  const recorded = context.history.find((entry) => entry.id === message.id)
  assert.equal(recorded?.kind, 'run_message')
  assert.equal(recorded?.runId, claim.run.id)
  assert.equal(recorded?.text, 'first run said this')
  const answered = context.history.find((entry) => entry.id === question.id)
  assert.equal(answered?.kind, 'answered_question')
  assert.equal(answered?.runId, claim.run.id)
  assert.match(answered?.text ?? '', /允许执行（shell）：list files/)
  assert.match(answered?.text ?? '', /allow-once \(Allow once\)/)
  assert.match(answered?.text ?? '', /reject-once \(Reject once\)/)
  assert.match(answered?.text ?? '', /A: allow-once/)
  assert.match(answered?.text ?? '', /does not authorize the current run/)
  assert.equal(domain.getIssueDetail(issue.id).questions.some((item) => item.id === question.id), false)
  const times = context.history.map((entry) => `${entry.createdAt}\0${entry.id}`)
  assert.deepEqual(times, [...times].sort())
  assert.equal(JSON.stringify(context).includes('workspacePath'), false)
  assert.equal(JSON.stringify(context).includes('configJson'), false)
})

test('undefined delivery prefers the accepted one; a pin, null, and a mismatch stay exact', (t) => {
  const { domain } = openTemp(t)
  const { project, profile, issue } = seedBasic(domain)
  const sibling = domain.createIssue(operator, issueInput(project.id, profile.id, 'Sibling'), idem({ title: 'Sibling' }))
  const firstClaim = domain.claimReadyIssue(workerA, { profileId: profile.id, baseRef: 'base-old' })
  assert.ok(firstClaim)
  assert.equal(firstClaim.issue.id, issue.id)
  const firstMessage = domain.addRunMessage(workerA, firstClaim.run.id, 'message from the old run')
  const oldDelivery = domain.completeRun(workerA, firstClaim.run.id, firstClaim.generation, delivery('sha-old'))
  const accepted = domain.acceptIssue(operator, issue.id, oldDelivery.id, domain.getIssue(issue.id).version)
  const applied = domain.markApplied(operator, issue.id, null, accepted.version)
  const reworked = domain.reworkIssue(operator, issue.id, oldDelivery.id, 'please revise the edge', applied.version)
  const secondClaim = domain.claimReadyIssue(workerA, { profileId: profile.id, baseRef: 'base-new' })
  assert.ok(secondClaim)
  const secondMessage = domain.addRunMessage(workerA, secondClaim.run.id, 'message from the new run')
  const newer = domain.completeRun(workerA, secondClaim.run.id, secondClaim.generation, delivery('sha-new'))
  const siblingClaim = domain.claimReadyIssue(workerA, { profileId: profile.id })
  assert.ok(siblingClaim)
  assert.equal(siblingClaim.issue.id, sibling.id)
  const foreign = domain.completeRun(workerA, siblingClaim.run.id, siblingClaim.generation, delivery('sha-foreign'))

  const pinned = buildIssueContext(domain, issue.id, oldDelivery.id)
  assert.equal(pinned.delivery?.id, oldDelivery.id)
  assert.equal(pinned.delivery?.manifestSha256, 'sha-old')
  assert.equal(pinned.delivery?.baseRef, 'base-old')
  assert.equal(pinned.delivery?.accepted, false)
  assert.equal(pinned.delivery?.applied, null)
  assert.equal(pinned.issue.status, domain.getIssue(issue.id).status)
  assert.equal(pinned.issue.version, domain.getIssue(issue.id).version)
  assert.equal(reworked.status, 'queued')
  const kinds = pinned.history.map((entry) => entry.id)
  assert.ok(kinds.includes(firstMessage.id))
  assert.ok(kinds.includes(secondMessage.id))
  assert.equal(pinned.history.find((entry) => entry.text === 'please revise the edge')?.kind, 'comment')

  const latest = buildIssueContext(domain, issue.id)
  assert.equal(latest.delivery?.id, newer.id)
  assert.equal(latest.delivery?.baseRef, 'base-new')
  assert.equal(latest.delivery?.accepted, false)

  const none = buildIssueContext(domain, issue.id, null)
  assert.equal(none.delivery, null)
  assert.ok(none.history.length >= 3)

  assert.throws(
    () => buildIssueContext(domain, issue.id, foreign.id),
    (error: unknown) => error instanceof DomainError && error.code === ErrorCode.invalidInput,
  )
  assert.throws(
    () => buildIssueContext(domain, issue.id, 'missing-delivery'),
    (error: unknown) => error instanceof DomainError && error.code === ErrorCode.notFound,
  )
})

test('an accepted delivery carries applied only while it remains the accepted id', (t) => {
  const { domain } = openTemp(t)
  const { profile, issue } = seedBasic(domain)
  const claim = domain.claimReadyIssue(workerA, { profileId: profile.id, baseRef: 'base-accepted' })
  assert.ok(claim)
  const delivered = domain.completeRun(workerA, claim.run.id, claim.generation, { ...delivery('sha-applied'), files: [] })
  const accepted = domain.acceptIssue(operator, issue.id, delivered.id, domain.getIssue(issue.id).version)
  const marked = domain.markApplied(operator, issue.id, null, accepted.version)

  const context = buildIssueContext(domain, issue.id)
  assert.equal(context.delivery?.id, delivered.id)
  assert.equal(context.delivery?.accepted, true)
  assert.deepEqual(context.delivery?.applied, marked.applied)
  assert.equal(context.issue.dependsOn.length, 0)
  assert.deepEqual(context.issue.relatedIssues, [])
})

test('same-timestamp history orders by id, and question history uses answeredAt', () => {
  const issue: Issue = {
    id: 'issue-1',
    projectId: 'project-1',
    title: 'Pinned',
    description: 'desc',
    acceptanceCriteria: ['holds'],
    dispatch: { mode: 'require', profileId: 'profile-1' },
    dependsOn: ['dep-1'],
    relatedIssues: [{ issueId: 'rel-1', deliveryId: 'del-rel' }],
    ownedPaths: ['src/a.ts'],
    readOnlyPaths: ['docs/spec.md'],
    status: 'accepted',
    version: 4,
    currentRunId: 'run-2',
    acceptedDeliveryId: 'del-accepted',
    applied: { at: '2026-10-13T00:00:03.000Z', revision: 'abc123' },
    createdAt: '2026-10-13T00:00:00.000Z',
    updatedAt: '2026-10-13T00:00:03.000Z',
  }
  const question: PendingQuestion = {
    id: 'q-1',
    runId: 'run-1',
    issueId: issue.id,
    createdAt: '2026-10-13T00:00:01.000Z',
    answeredAt: '2026-10-13T00:00:05.000Z',
    questions: [{
      id: 'choice',
      text: 'Which path?',
      kind: 'single',
      options: ['src/a.ts', 'src/b.ts'],
      required: true,
    }],
    answers: { choice: 'src/a.ts' },
  }
  const domain = {
    getIssue: () => issue,
    listRuns: () => [
      { id: 'run-2', baseRef: 'base-2' },
      { id: 'run-1', baseRef: 'base-1' },
    ],
    getDelivery: (id: string) => {
      if (id === 'missing') {
        throw new DomainError(ErrorCode.notFound, 'Delivery not found')
      }
      return {
        id,
        issueId: id === 'other-issue-delivery' ? 'other' : issue.id,
        runId: id === 'del-accepted' ? 'run-1' : 'run-2',
        profileId: 'profile-1',
        profileRevision: 1,
        summary: id,
        finalResponse: null,
        files: [],
        evidence: [{ kind: 'verification' as const, label: 'check', outcome: 'unknown' as const, detail: null }],
        manifestSha256: `sha-${id}`,
        createdAt: '2026-10-13T00:00:02.000Z',
      }
    },
    listDeliveries: () => [],
    listComments: () => [
      { id: 'c-b', issueId: issue.id, text: 'later id', author: 'operator-1', createdAt: '2026-10-13T00:00:04.000Z', delivered: true },
      { id: 'c-a', issueId: issue.id, text: 'earlier id', author: 'operator-1', createdAt: '2026-10-13T00:00:04.000Z', delivered: false },
    ],
    listRunMessages: (runId: string) => [{
      id: runId === 'run-1' ? 'm-1' : 'm-2',
      runId,
      text: `message ${runId}`,
      stored: true as const,
      delivered: true,
      createdAt: '2026-10-13T00:00:04.000Z',
    }],
    listAnsweredQuestions: () => [question],
  } as unknown as DomainService

  const accepted = buildIssueContext(domain, issue.id)
  assert.equal(accepted.delivery?.id, 'del-accepted')
  assert.equal(accepted.delivery?.baseRef, 'base-1')
  assert.equal(accepted.delivery?.accepted, true)
  assert.deepEqual(accepted.delivery?.applied, { at: '2026-10-13T00:00:03.000Z', revision: 'abc123' })
  assert.deepEqual(accepted.issue.relatedIssues, [{ issueId: 'rel-1', deliveryId: 'del-rel' }])
  assert.deepEqual(accepted.issue.dependsOn, ['dep-1'])
  assert.deepEqual(accepted.issue.ownedPaths, ['src/a.ts'])
  assert.deepEqual(
    accepted.history.map((entry) => entry.id),
    ['c-a', 'c-b', 'm-1', 'm-2', 'q-1'],
  )
  const answered = accepted.history.find((entry) => entry.id === 'q-1')
  assert.equal(answered?.createdAt, '2026-10-13T00:00:05.000Z')
  assert.match(answered?.text ?? '', /Q: Which path\?/)
  assert.match(answered?.text ?? '', /kind: single/)
  assert.match(answered?.text ?? '', /options: src\/a\.ts, src\/b\.ts/)
  assert.match(answered?.text ?? '', /A: src\/a\.ts/)
  assert.equal((answered?.text ?? '').includes('does not authorize'), false)

  const pinned = buildIssueContext(domain, issue.id, 'del-later')
  assert.equal(pinned.delivery?.id, 'del-later')
  assert.equal(pinned.delivery?.baseRef, 'base-2')
  assert.equal(pinned.delivery?.accepted, false)
  assert.equal(pinned.delivery?.applied, null)
  assert.equal(buildIssueContext(domain, issue.id, null).delivery, null)
  assert.throws(
    () => buildIssueContext(domain, issue.id, 'other-issue-delivery'),
    (error: unknown) => error instanceof DomainError && error.code === ErrorCode.invalidInput,
  )
  assert.throws(
    () => buildIssueContext(domain, issue.id, 'missing'),
    (error: unknown) => error instanceof DomainError && error.code === ErrorCode.notFound,
  )
})
