import { DEFAULT_HARNESS_ID, getHarness, type Run, type RunSummary } from '@allmind/contracts'
import type { DomainService } from '@allmind/plugin-domain'
import { profileModelId, type ProcessFacts, type RouteSelection } from '@allmind/plugin-runtime-dsh'

interface ExecutorEventData {
  harnessId?: string
  path?: string | null
  version?: string | null
  versionSource?: 'inspected' | 'cache'
  detail?: string | null
}

/**
 * Compact run view for the agent status surfaces. Route and executor facts
 * come from recorded run events; nothing is re-derived from the runtime.
 */
export function buildRunSummary(domain: DomainService, run: Run): RunSummary {
  const harnessId = run.executionSnapshot?.harnessId ?? DEFAULT_HARNESS_ID
  const agent = getHarness(harnessId)?.agent ?? 'dsh'
  const events = domain.latestRunEvents(run.id, ['run.route', 'run.executor', 'run.process_facts', 'run.process_exit'])

  const route = (events.get('run.route')?.data as { route?: RouteSelection } | undefined)?.route
  const actual = route?.modelOptionValue
    ? {
        modelId: profileModelId(agent, route.modelOptionValue),
        wireValue: route.modelOptionValue,
        reasoningEffort: route.reasoningEffort ?? null,
        source: 'client_route' as const,
      }
    : null

  let executable: RunSummary['executable'] = null
  const executorEvent = events.get('run.executor')?.data as ExecutorEventData | undefined
  if (executorEvent && (executorEvent.path !== undefined || executorEvent.version !== undefined)) {
    executable = {
      path: executorEvent.path ?? null,
      version: executorEvent.version ?? null,
      versionSource: executorEvent.versionSource ?? null,
    }
  } else {
    const facts = events.get('run.process_facts')?.data as ProcessFacts | undefined
    if (facts?.executable) {
      executable = { path: facts.executable.path, version: null, versionSource: 'process_facts' }
    }
  }

  const processExit = events.get('run.process_exit')?.data as { rangeExited?: boolean } | undefined

  return {
    runId: run.id,
    attempt: run.attempt,
    status: run.status,
    profileId: run.profileId,
    profileRevision: run.profileRevision,
    harnessId,
    requested: { modelId: run.modelId, reasoningEffort: run.reasoningEffort },
    actual,
    executable,
    sessionId: run.sessionId,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    lastEventAt: domain.lastRunEventAt(run.id),
    exit: { confirmed: processExit?.rangeExited ?? null },
    usage: null,
  }
}
