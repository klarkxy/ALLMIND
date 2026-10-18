import type { IssueStatus } from '@allmind/contracts'

export type FailureCategory =
  | 'range_unconfirmed' | 'executor_missing' | 'auth_required'
  | 'model_ambiguous' | 'model_unavailable' | 'effort_unsupported'
  | 'quota_exceeded' | 'provider_unavailable' | 'timeout'
  | 'executor_start_failed' | 'delivery_rejected' | 'service_interrupted'
  | 'worker_exit' | 'environment_blocked' | 'unknown'

export interface FailureClassification {
  category: FailureCategory
  retryable: boolean
  nextAction: string
}

export interface FailureInput {
  /** data.diagnostic of the run's latest run.failed / run.recovery_required event. */
  diagnostic: string | null
  /** Concatenated text of the last few run.log events. */
  stderrTail: string | null
  issueStatus: IssueStatus | null
  /** Set by the caller when the project dispatch reports an environmentBlock. */
  environmentBlocked?: boolean
}

/**
 * Ordered rules: the first matching category wins. Authentication and quota
 * signals may live only in the stderr tail, so both fields are scanned; the
 * diagnostic alone covers the rest.
 */
const RULES: Array<{ category: FailureCategory; retryable: boolean; nextAction: string; pattern: RegExp }> = [
  { category: 'range_unconfirmed', retryable: false, nextAction: 'Confirm the worker processes are gone, restart the ALLMIND service, then retry', pattern: /process range (did not exit|exit is unconfirmed)|exit is unconfirmed/i },
  { category: 'executor_missing', retryable: false, nextAction: 'Install/log in to the client or fix the profile command; run check_profile', pattern: /CLI command is unavailable|ENOENT|is not recognized as an internal/i },
  { category: 'auth_required', retryable: false, nextAction: 'Log the client in outside ALLMIND, run check_profile, then rework', pattern: /auth(entication)?[ _-]?required|not (logged|signed) in|log ?in required|unauthori[sz]ed|\b401\b|invalid api key|please (log ?in|sign in)/i },
  { category: 'model_ambiguous', retryable: false, nextAction: 'Set the profile modelId to one of the listed candidates (update_profile), then rework', pattern: /matches several models/i },
  { category: 'model_unavailable', retryable: false, nextAction: 'probe_executor to list models, update_profile, then rework', pattern: /does not advertise (CLI )?model|did not confirm (the selected )?(provider and )?model|model[^\n]{0,40}(not found|unavailable|not supported|does not exist)/i },
  { category: 'effort_unsupported', retryable: false, nextAction: 'Use a supported effort (probe_executor) via update_profile', pattern: /reasoning effort|does not support effort|does not advertise (reasoning_effort|thinking|effort|thought)/i },
  { category: 'quota_exceeded', retryable: true, nextAction: 'Wait for the provider limit to reset or lower concurrency, then rework', pattern: /\b429\b|rate.?limit|quota|insufficient (balance|credit|funds)|too many requests|usage limit/i },
  { category: 'provider_unavailable', retryable: true, nextAction: 'Retry later with rework', pattern: /\b50[234]\b|overloaded|service unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|network error|bad gateway/i },
  { category: 'timeout', retryable: true, nextAction: 'Rework with a smaller task or retry', pattern: /timed out|deadline exceeded|timeout/i },
  { category: 'executor_start_failed', retryable: false, nextAction: 'Run check_profile to diagnose the client', pattern: /exited during ACP startup|ACP startup/i },
  { category: 'delivery_rejected', retryable: true, nextAction: 'Rework with instructions to stay within scope', pattern: /Read-only Runs cannot publish|outside the issue scope/i },
  { category: 'service_interrupted', retryable: true, nextAction: 'Rework to retry from the preserved checkpoint or delivery', pattern: /Service stopped|interrupted/i },
  { category: 'worker_exit', retryable: true, nextAction: 'Inspect get_transcript, then rework', pattern: /exited unsuccessfully|exited during ACP prompt|Run ended with|Follow-up ended with/i },
]

/** Classify a failed or recovery_required issue/run; never schedules retries itself. */
export function classifyFailure(input: FailureInput): FailureClassification {
  if (input.environmentBlocked) {
    return { category: 'environment_blocked', retryable: false, nextAction: 'check_project_environment' }
  }
  const text = `${input.diagnostic ?? ''}\n${input.stderrTail ?? ''}`
  if (input.issueStatus === 'recovery_required') {
    return { category: 'range_unconfirmed', retryable: false, nextAction: 'Confirm the worker processes are gone, restart the ALLMIND service, then retry' }
  }
  for (const rule of RULES) {
    if (rule.pattern.test(text)) {
      return { category: rule.category, retryable: rule.retryable, nextAction: rule.nextAction }
    }
  }
  return { category: 'unknown', retryable: false, nextAction: 'Inspect get_transcript' }
}

const CAPACITY_REASONS = new Set(['global_capacity', 'storage_capacity', 'profile_capacity', 'provider_capacity'])

/**
 * Suggested next agent actions for an issue in its current state. Ordering
 * matches the escalation ladder: fix the blocker first, then resume work.
 */
export function nextActionsForIssue(input: {
  status: IssueStatus
  /** Dispatch decision reason for queued/blocked issues. */
  blocker?: string | null
  retryable?: boolean | null
  applied?: boolean
  hasFiles?: boolean
  hasActiveEvaluation?: boolean
}): string[] {
  switch (input.status) {
    case 'needs_input': return ['answer']
    case 'awaiting_review': return ['get_result', 'accept', 'rework', 'evaluate']
    case 'accepted':
      if (!input.applied && input.hasFiles) return ['mark_applied']
      return input.hasActiveEvaluation ? [] : ['evaluate']
    case 'failed':
      return input.retryable ? ['rework', 'cancel'] : ['check_profile', 'update_profile', 'rework', 'cancel']
    case 'recovery_required': return ['restart_service']
    case 'queued':
    case 'blocked': {
      const actions = ['wait']
      const reason = input.blocker
      if (reason && CAPACITY_REASONS.has(reason)) actions.push('update_scheduler')
      else if (reason === 'paused') actions.push('set_project_dispatch')
      else if (reason === 'environment') actions.push('check_project_environment')
      else if (reason === 'archived') actions.push('archive_project')
      else if (reason === 'profile_unavailable') actions.push('update_profile')
      return actions
    }
    case 'starting':
    case 'running': return ['wait', 'send', 'cancel']
    default: return []
  }
}
