import { createHash } from 'node:crypto'
import { buildIssueContext, type DomainService } from '@lachesis/plugin-domain'
import { ApplicationError } from '@lachesis/plugin-scheduler'

export function searchIssueSummaries(domain: DomainService, projectId: string, input: Record<string, unknown>) {
  const page = domain.listIssues({ projectId, query: String(input.query ?? ''),
    ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}), limit: Number(input.limit ?? 20) })
  return { ...page, items: page.items.map((issue) => {
    const deliveries = domain.listDeliveries(issue.id)
    const delivery = deliveries.find((item) => item.id === issue.acceptedDeliveryId) ?? deliveries.at(-1)
    return { issueId: issue.id, title: issue.title, status: issue.status, version: issue.version,
      ownedPaths: issue.ownedPaths ?? [], relatedIssues: issue.relatedIssues ?? [], updatedAt: issue.updatedAt,
      delivery: delivery ? { deliveryId: delivery.id, runId: delivery.runId, summary: delivery.summary.slice(0, 500),
        summaryTruncated: delivery.summary.length > 500, files: delivery.files.slice(0, 20).map((file) => file.path),
        fileCount: delivery.files.length, accepted: issue.acceptedDeliveryId === delivery.id,
        applied: issue.acceptedDeliveryId === delivery.id ? issue.applied : null } : null }
  }) }
}

/** Text windows bound model input without silently discarding any source material. */
export function readIssueContext(domain: DomainService, issueId: string, input: Record<string, unknown>) {
  const context = buildIssueContext(domain, issueId, input.deliveryId as string | null | undefined)
  const { history, capturedAt, ...overview } = context
  const section = input.section === 'history' ? 'history' : 'overview'
  const fullText = JSON.stringify(section === 'history' ? history : overview, null, 2)
  const sha256 = createHash('sha256').update(fullText).digest('hex')
  if (input.expectedSha256 !== undefined && input.expectedSha256 !== sha256) {
    throw new ApplicationError('context_changed', 409, 'Ticket context changed; restart reading this section from offset 0')
  }
  const offset = Number(input.offset ?? 0)
  const limit = Number(input.limit ?? 6000)
  const end = Math.min(fullText.length, offset + limit)
  return { issueId, issueVersion: context.issue.version, capturedAt, section, sha256,
    deliveryId: context.delivery?.id ?? null, offset, totalChars: fullText.length,
    text: fullText.slice(offset, end), nextOffset: end < fullText.length ? end : null,
    truncated: end < fullText.length }
}
