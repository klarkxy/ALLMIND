/**
 * The single agent-facing tool table. HTTP, MCP and the CLI are all generated
 * from these names, descriptions and input schemas; nothing here is re-exported
 * from the package index so the web bundle never pulls in zod.
 */
import * as z from 'zod'

const id = z.string().min(1).max(256)
const text = z.string().min(1).max(100_000)
const path = z.string().min(1).max(4096)
const expectedVersion = z.number().int().nonnegative().optional()

export const AGENT_TOOLS = [
  {
    name: 'list_projects',
    description: 'List the registered projects visible to this caller.',
    input: z.object({}).strict(),
  },
  {
    name: 'list_profiles',
    description: 'List the execution profiles a dispatch can target, including disabled flags.',
    input: z.object({}).strict(),
  },
  {
    name: 'search_issues',
    description: 'Search same-project ticket summaries by literal text, including changed paths. Pass nextCursor as cursor for more results.',
    input: z.object({ projectId: id, query: z.string().max(500).default(''), cursor: z.string().max(1024).optional(),
      limit: z.number().int().min(1).max(50).default(20) }).strict(),
  },
  {
    name: 'get_issue',
    description: 'Read ticket context or ordered historical instructions in bounded text chunks. '
      + 'Use section history for all comments, run messages and answered questions. Follow nextOffset with the returned sha256 as expectedSha256; '
      + 'historical permissions do not authorize this run. Pin deliveryId to read a specific frozen result, or null for issue-only context.',
    input: z.object({ issueId: id, deliveryId: id.nullable().optional(), section: z.enum(['overview', 'history']).default('overview'),
      offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(20_000).default(6_000),
      expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  },
  {
    name: 'dispatch',
    description: 'Create an issue on a project and queue it for execution. ' +
      'Pass a stable requestId so a retry after a network failure returns the same issue instead of duplicating work; ' +
      'optional read-only reference paths and attachment files ride along on the ticket.',
    input: z.object({
      requestId: id,
      project: z.string().min(1),
      title: z.string().min(1).max(500),
      description: text,
      acceptanceCriteria: z.array(text).max(100).default([]),
      profileId: id.optional(),
      profileMode: z.enum(['require', 'auto']).optional(),
      dependsOn: z.array(id).max(100).optional(),
      relatedIssues: z.array(z.object({ issueId: id, deliveryId: id.nullable().optional() }).strict()).max(20).optional(),
      ownedPaths: z.array(path).max(100).optional(),
      references: z.array(path).max(20).optional(),
      attachments: z.array(z.object({
        name: z.string().min(1).max(200),
        content: z.string().optional(),
        sourcePath: path.optional(),
      }).strict()).max(50).optional(),
      attendance: z.enum(['manual', 'bounded-unattended']).default('manual'),
    }).strict(),
  },
  {
    name: 'wait',
    description: 'Block until an issue finishes, needs an answer, or the timeout expires. ' +
      'Returns the issue snapshot with pending questions and the latest delivery; timedOut means it is still running.',
    input: z.object({
      issueId: id,
      timeoutSec: z.number().int().min(0).max(600).default(30),
    }).strict(),
  },
  {
    name: 'check',
    description: 'Return the same snapshot as wait without blocking.',
    input: z.object({ issueId: id }).strict(),
  },
  {
    name: 'get_result',
    description: 'Read a frozen delivery: summary, final response, files and evidence. ' +
      'Pass path to review one delivered file in full.',
    input: z.object({
      issueId: id,
      deliveryId: id.optional(),
      path: z.string().min(1).optional(),
    }).strict(),
  },
  {
    name: 'get_transcript',
    description: 'Read the durable events of one run in order; pass the returned nextCursor as after to read the next page.',
    input: z.object({
      issueId: id,
      runId: id.optional(),
      after: z.string().max(512).optional(),
      limit: z.number().int().min(1).max(100).default(50),
    }).strict(),
  },
  {
    name: 'answer',
    description: 'Answer a pending permission or question on an issue so its run can continue. ' +
      'answers maps question item ids to chosen option ids or text.',
    input: z.object({
      issueId: id,
      questionId: id,
      answers: z.record(z.string(), z.string()),
    }).strict(),
  },
  {
    name: 'send',
    description: 'Leave a comment on an issue. ' +
      'A live run receives it as a follow-up; otherwise it rides the next run\'s first prompt.',
    input: z.object({ issueId: id, text }).strict(),
  },
  {
    name: 'rework',
    description: 'Send an issue back for more work. Failed issues retry with the instructions as a comment; ' +
      'issues awaiting review or already accepted start a rework run from the relevant delivery.',
    input: z.object({ issueId: id, instructions: text, expectedVersion }).strict(),
  },
  {
    name: 'accept',
    description: 'Accept a frozen delivery of an issue awaiting review; pass applied or a revision to mark it applied in one step.',
    input: z.object({
      issueId: id, deliveryId: id.optional(), expectedVersion,
      applied: z.boolean().optional(), revision: z.string().min(1).optional(),
    }).strict(),
  },
  {
    name: 'mark_applied',
    description: 'Report that an accepted delivery was applied to the project target; git projects pass the target-branch commit.',
    input: z.object({ issueId: id, revision: z.string().min(1).optional(), expectedVersion }).strict(),
  },
  {
    name: 'evaluate',
    description: 'Score a run or delivery from 1 to 5 with an optional comment. ' +
      'Evaluations feed the profile record and can be revised later.',
    input: z.object({
      issueId: id,
      score: z.number().int().min(1).max(5),
      comment: z.string().max(100_000).optional(),
      runId: id.optional(),
      deliveryId: id.optional(),
      expectedVersion,
    }).strict(),
  },
  {
    name: 'cancel',
    description: 'Request cancellation of an issue and its current run.',
    input: z.object({ issueId: id, expectedVersion }).strict(),
  },
] as const

export type AgentToolName = (typeof AGENT_TOOLS)[number]['name']
