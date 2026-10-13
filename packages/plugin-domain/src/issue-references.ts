import type { IssueReference } from '@lachesis/contracts'
import type { DomainService } from './service.ts'
import { DomainError, ErrorCode } from './errors.ts'

/** Resolve once inside the creation transaction; later rework cannot move these references. */
export function resolveIssueReferences(domain: DomainService, projectId: string, value: unknown): IssueReference[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20) {
    throw new DomainError(ErrorCode.invalidInput, 'relatedIssues must contain at most 20 references')
  }
  const result: IssueReference[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || typeof entry.issueId !== 'string' || !entry.issueId
      || (entry.deliveryId !== undefined && entry.deliveryId !== null && typeof entry.deliveryId !== 'string')) {
      throw new DomainError(ErrorCode.invalidInput, 'Each related issue needs an issueId and optional deliveryId')
    }
    const issue = domain.getIssue(entry.issueId)
    if (issue.projectId !== projectId) throw new DomainError(ErrorCode.invalidInput, 'Related issues must belong to the same project')
    const deliveryId = entry.deliveryId === undefined
      ? issue.acceptedDeliveryId ?? domain.listDeliveries(issue.id).at(-1)?.id ?? null
      : entry.deliveryId
    if (deliveryId !== null && domain.getDelivery(deliveryId).issueId !== issue.id) {
      throw new DomainError(ErrorCode.invalidInput, 'Referenced delivery does not belong to the related issue')
    }
    if (!result.some((ref) => ref.issueId === issue.id && ref.deliveryId === deliveryId)) result.push({ issueId: issue.id, deliveryId })
  }
  return result
}
