import type { Delivery, Issue } from '@lachesis/contracts'
import { DomainError, ErrorCode } from './errors.ts'
import type { DomainService } from './service.ts'
import type { PendingQuestion, PendingQuestionItem } from './types.ts'

/**
 * One ordered instruction a later worker can read. Comments, run messages,
 * and answered questions stay verbatim; nothing here is a summary.
 */
export interface IssueContextHistoryEntry {
  kind: 'comment' | 'run_message' | 'answered_question'
  id: string
  runId: string | null
  createdAt: string
  text: string
}

/** Delivery fields plus the producing run's base and whether this delivery is the accepted one. */
export type IssueContextDelivery = Delivery & {
  baseRef: string | null
  accepted: boolean
  applied: Issue['applied']
}

/**
 * Deterministic handoff for a fresh worker and for a live same-project read.
 * Paths, harness configuration, secrets, raw events, and private workspaces
 * stay out. A prior permission answer is history, not a grant for this run.
 */
export interface IssueContext {
  capturedAt: string
  issue: {
    id: string
    projectId: string
    title: string
    description: string
    acceptanceCriteria: string[]
    status: Issue['status']
    version: number
    ownedPaths: string[]
    readOnlyPaths: string[]
    relatedIssues: NonNullable<Issue['relatedIssues']>
    dependsOn: string[]
  }
  delivery: IssueContextDelivery | null
  history: IssueContextHistoryEntry[]
}

const HISTORICAL_GRANT =
  'Historical record only. This answer does not authorize the current run.'

/**
 * Build issue context from the live domain.
 * An omitted delivery id selects the accepted delivery, or the latest delivery
 * when none is accepted. Explicit null selects no delivery. An explicit id
 * must belong to this issue.
 */
export function buildIssueContext(
  domain: DomainService,
  issueId: string,
  deliveryId?: string | null,
): IssueContext {
  const issue = domain.getIssue(issueId)
  const runs = domain.listRuns(issue.id)
  const selected = selectDelivery(domain, issue, deliveryId)
  const baseRef = selected ? runs.find((run) => run.id === selected.runId)?.baseRef ?? null : null
  const accepted = selected !== null && issue.acceptedDeliveryId === selected.id
  return {
    capturedAt: new Date().toISOString(),
    issue: {
      id: issue.id,
      projectId: issue.projectId,
      title: issue.title,
      description: issue.description,
      acceptanceCriteria: [...issue.acceptanceCriteria],
      status: issue.status,
      version: issue.version,
      ownedPaths: [...(issue.ownedPaths ?? [])],
      readOnlyPaths: [...(issue.readOnlyPaths ?? [])],
      relatedIssues: (issue.relatedIssues ?? []).map((reference) => ({
        issueId: reference.issueId,
        deliveryId: reference.deliveryId,
      })),
      dependsOn: [...issue.dependsOn],
    },
    delivery: selected
      ? {
          ...selected,
          files: selected.files.map((file) => ({ ...file })),
          evidence: selected.evidence.map((item) => ({ ...item })),
          baseRef,
          accepted,
          applied: accepted && issue.applied ? { ...issue.applied } : null,
        }
      : null,
    history: historyEntries(domain, issue.id, runs.map((run) => run.id)),
  }
}

function selectDelivery(domain: DomainService, issue: Issue, deliveryId: string | null | undefined): Delivery | null {
  if (deliveryId === null) return null
  if (deliveryId !== undefined) {
    const delivery = domain.getDelivery(deliveryId)
    if (delivery.issueId !== issue.id) {
      throw new DomainError(ErrorCode.invalidInput, 'Delivery does not belong to this issue')
    }
    return delivery
  }
  if (issue.acceptedDeliveryId) {
    const accepted = domain.getDelivery(issue.acceptedDeliveryId)
    if (accepted.issueId === issue.id) return accepted
  }
  const deliveries = domain.listDeliveries(issue.id)
  return deliveries.length > 0 ? deliveries[deliveries.length - 1]! : null
}

function historyEntries(domain: DomainService, issueId: string, runIds: readonly string[]): IssueContextHistoryEntry[] {
  const comments = domain.listComments(issueId).map((comment): IssueContextHistoryEntry => ({
    kind: 'comment',
    id: comment.id,
    runId: null,
    createdAt: comment.createdAt,
    text: comment.text,
  }))
  const messages = runIds.flatMap((runId) => domain.listRunMessages(runId).map((message): IssueContextHistoryEntry => ({
    kind: 'run_message',
    id: message.id,
    runId: message.runId,
    createdAt: message.createdAt,
    text: message.text,
  })))
  const questions = domain.listAnsweredQuestions(issueId).map((question): IssueContextHistoryEntry => ({
    kind: 'answered_question',
    id: question.id,
    runId: question.runId,
    createdAt: question.answeredAt ?? question.createdAt,
    text: questionText(question),
  }))
  return [...comments, ...messages, ...questions].sort(byCreatedThenId)
}

function byCreatedThenId(left: IssueContextHistoryEntry, right: IssueContextHistoryEntry): number {
  if (left.createdAt < right.createdAt) return -1
  if (left.createdAt > right.createdAt) return 1
  if (left.id < right.id) return -1
  if (left.id > right.id) return 1
  return 0
}

function questionText(question: PendingQuestion): string {
  const body = question.questions.map((item) => itemText(item, question.answers)).join('\n')
  const historical = question.questions.some((item) => item.id === 'optionId' && item.options !== undefined)
  return historical ? `${body}\n${HISTORICAL_GRANT}` : body
}

function itemText(item: PendingQuestionItem, answers: Record<string, string> | null): string {
  const lines = [`Q: ${item.text}`]
  if (item.kind !== undefined) lines.push(`kind: ${item.kind}`)
  if (item.options !== undefined) {
    const rendered = item.options.map((option) => {
      const label = item.optionLabels?.[option]
      return label !== undefined && label !== option ? `${option} (${label})` : option
    })
    lines.push(`options: ${rendered.join(', ')}`)
  }
  const answer = answers?.[item.id]
  lines.push(`A: ${answer ?? ''}`)
  return lines.join('\n')
}
