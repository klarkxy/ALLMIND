import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyFailure, nextActionsForIssue } from '../src/failure.ts'

const base = { diagnostic: null, stderrTail: null, issueStatus: 'failed' as const }

test('classifyFailure maps each category in order', () => {
  const cases: Array<[Parameters<typeof classifyFailure>[0], string, boolean]> = [
    [{ ...base, issueStatus: 'recovery_required' }, 'range_unconfirmed', false],
    [{ ...base, diagnostic: 'Worker process range did not exit' }, 'range_unconfirmed', false],
    [{ ...base, diagnostic: 'CLI command is unavailable: kimi' }, 'executor_missing', false],
    [{ ...base, diagnostic: 'spawn missing-tool ENOENT' }, 'executor_missing', false],
    [{ ...base, diagnostic: 'authentication required by provider' }, 'auth_required', false],
    [{ ...base, diagnostic: 'model m matches several models: a, b' }, 'model_ambiguous', false],
    [{ ...base, diagnostic: 'executor does not advertise model "x"' }, 'model_unavailable', false],
    [{ ...base, diagnostic: 'model tiny not found in catalog' }, 'model_unavailable', false],
    [{ ...base, diagnostic: 'profile reasoning effort "max" is not offered' }, 'effort_unsupported', false],
    [{ ...base, diagnostic: '429 too many requests' }, 'quota_exceeded', true],
    [{ ...base, diagnostic: 'insufficient balance on the account' }, 'quota_exceeded', true],
    [{ ...base, diagnostic: 'provider returned 503 service unavailable' }, 'provider_unavailable', true],
    [{ ...base, diagnostic: 'connect ECONNREFUSED' }, 'provider_unavailable', true],
    [{ ...base, diagnostic: 'request timed out after 30s' }, 'timeout', true],
    [{ ...base, diagnostic: 'process exited during ACP startup' }, 'executor_start_failed', false],
    [{ ...base, diagnostic: 'Read-only Runs cannot publish a delivery' }, 'delivery_rejected', true],
    [{ ...base, diagnostic: 'Service stopped before worker prompt' }, 'service_interrupted', true],
    [{ ...base, diagnostic: 'Run ended with cancelled' }, 'worker_exit', true],
    [{ ...base, diagnostic: 'something entirely unforeseen' }, 'unknown', false],
  ]
  for (const [input, category, retryable] of cases) {
    const result = classifyFailure(input)
    assert.equal(result.category, category, JSON.stringify(input))
    assert.equal(result.retryable, retryable, JSON.stringify(input))
    assert.equal(typeof result.nextAction, 'string')
  }
})

test('auth and quota are detected from the stderr tail alone', () => {
  const auth = classifyFailure({ ...base, diagnostic: 'Run ended with error', stderrTail: 'Error: 401 unauthorized; please log in' })
  assert.equal(auth.category, 'auth_required')
  const quota = classifyFailure({ ...base, diagnostic: 'worker failed', stderrTail: 'rate limit exceeded, retry in 60s' })
  assert.equal(quota.category, 'quota_exceeded')
})

test('environmentBlocked wins over every signal', () => {
  const result = classifyFailure({ ...base, diagnostic: 'spawn ENOENT', environmentBlocked: true })
  assert.equal(result.category, 'environment_blocked')
  assert.equal(result.nextAction, 'check_project_environment')
})

test('nextActionsForIssue follows the status ladder', () => {
  assert.deepEqual(nextActionsForIssue({ status: 'needs_input' }), ['answer'])
  assert.deepEqual(nextActionsForIssue({ status: 'awaiting_review' }), ['get_result', 'accept', 'rework', 'evaluate'])
  assert.deepEqual(nextActionsForIssue({ status: 'accepted', hasFiles: true }), ['mark_applied'])
  assert.deepEqual(nextActionsForIssue({ status: 'accepted', applied: true }), ['evaluate'])
  assert.deepEqual(nextActionsForIssue({ status: 'accepted', applied: true, hasActiveEvaluation: true }), [])
  assert.deepEqual(nextActionsForIssue({ status: 'failed', retryable: true }), ['rework', 'cancel'])
  assert.deepEqual(nextActionsForIssue({ status: 'failed', retryable: false }), ['check_profile', 'update_profile', 'rework', 'cancel'])
  assert.deepEqual(nextActionsForIssue({ status: 'recovery_required' }), ['restart_service'])
  assert.deepEqual(nextActionsForIssue({ status: 'running' }), ['wait', 'send', 'cancel'])
  assert.deepEqual(nextActionsForIssue({ status: 'queued', blocker: 'global_capacity' }), ['wait', 'update_scheduler'])
  assert.deepEqual(nextActionsForIssue({ status: 'blocked', blocker: 'paused' }), ['wait', 'set_project_dispatch'])
  assert.deepEqual(nextActionsForIssue({ status: 'blocked', blocker: 'environment' }), ['wait', 'check_project_environment'])
  assert.deepEqual(nextActionsForIssue({ status: 'queued', blocker: 'archived' }), ['wait', 'archive_project'])
  assert.deepEqual(nextActionsForIssue({ status: 'queued', blocker: 'profile_unavailable' }), ['wait', 'update_profile'])
  assert.deepEqual(nextActionsForIssue({ status: 'cancelled' }), [])
})
