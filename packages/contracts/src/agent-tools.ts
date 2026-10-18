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
      'A live run receives it as a follow-up; otherwise it rides the next run\'s first prompt. ' +
      'Reuse requestId and the same input when retrying; use a new requestId for a new message.',
    input: z.object({ requestId: id, issueId: id, text }).strict(),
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
      'Evaluations feed the profile record and can be revised later. ' +
      'Reuse requestId for retries; use a new requestId for an intentional rating revision.',
    input: z.object({
      requestId: id,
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
  {
    name: 'get_project',
    description: 'Show one project with its durable dispatch state and per-status issue counts.',
    input: z.object({ projectId: id }).strict(),
  },
  {
    name: 'inspect_project_target',
    description: 'Read-only check of a candidate project target: path existence, overlap with registered projects ' +
      'and the service data directory, and git repository/branch state. Run this before create_project or ' +
      'a rootPath change in update_project.',
    input: z.object({
      rootPath: path.describe('Absolute local path'),
      kind: z.enum(['git', 'files']).optional().describe('git requires an initialized work tree'),
      targetBranch: z.string().min(1).optional().describe('For git projects the named local branch must exist'),
    }).strict(),
  },
  {
    name: 'create_project',
    description: 'Register a project on an existing local directory. The target is validated exactly like ' +
      'inspect_project_target reports; a git project must be an initialized work tree. Retries with the same ' +
      'requestId and identical input return the original project.',
    input: z.object({
      requestId: id.describe('Fresh unique ID per intended creation; reuse it to retry a lost response'),
      name: z.string().min(1).max(200),
      kind: z.enum(['git', 'files']),
      rootPath: path.describe('Absolute local path'),
      targetBranch: z.string().min(1).optional().describe('git projects only: a local branch that must exist'),
      verificationCommand: z.string().min(1).max(2000).optional(),
    }).strict(),
  },
  {
    name: 'update_project',
    description: 'Edit a project name, target directory, target branch or verification command. ' +
      'expectedVersion must equal project.version from get_project or list_projects. Changing rootPath or ' +
      'targetBranch is refused while work is live (project_busy); kind cannot change.',
    input: z.object({
      projectId: id,
      expectedVersion: z.number().int().nonnegative(),
      name: z.string().min(1).max(200).optional(),
      rootPath: path.optional(),
      targetBranch: z.string().min(1).nullable().optional().describe('null clears the branch requirement'),
      verificationCommand: z.string().min(1).max(2000).nullable().optional().describe('null clears the command'),
    }).strict(),
  },
  {
    name: 'set_project_dispatch',
    description: 'Pause or resume new claims on a project. Pausing never cancels runs already in flight; ' +
      'they finish normally. expectedVersion is the dispatch-state version from get_project.dispatch.version, ' +
      'not the project version.',
    input: z.object({ projectId: id, paused: z.boolean(), expectedVersion: z.number().int().nonnegative() }).strict(),
  },
  {
    name: 'archive_project',
    description: 'Archive a project so it stops accepting and dispatching work, or unarchive it. History is kept; ' +
      'archiving is refused while runs are live (project_busy). expectedVersion must equal project.version.',
    input: z.object({ projectId: id, archived: z.boolean(), expectedVersion: z.number().int().nonnegative() }).strict(),
  },
  {
    name: 'check_project_environment',
    description: 'Probe runtime readiness for a project (optionally with a profile) in a private directory and ' +
      'return the diagnosis. A pass clears a stored environment block; a failure leaves it recorded.',
    input: z.object({ projectId: id, profileId: id.optional() }).strict(),
  },
  {
    name: 'get_profile',
    description: 'Show one execution profile with its bound config revisions, per-revision score history and ' +
      'the number of runs live on it right now.',
    input: z.object({ profileId: id }).strict(),
  },
  {
    name: 'create_profile',
    description: 'Create an execution profile. harnessId must be a known harness id. ' +
      'DSH-style harnesses need providerRef and modelId; CLI executors may leave modelId empty for the client default. ' +
      'command overrides the executable (program path plus args; credentials are rejected). Retries with the same ' +
      'requestId and identical input return the original profile.',
    input: z.object({
      requestId: id.describe('Fresh unique ID per intended creation; reuse it to retry a lost response'),
      name: z.string().min(1).max(200),
      harnessId: z.string().min(1).max(200),
      modelId: z.string().max(200).optional().describe('Empty string means the executor default'),
      providerRef: z.string().max(200).optional().describe('Provider credential reference; DSH harnesses only'),
      reasoningEffort: z.string().max(100).nullable().optional(),
      command: z.array(z.string().min(1).max(4096)).min(1).max(32).optional(),
      maxAccessMode: z.enum(['read-only', 'workspace-write']).optional(),
      maxAttendance: z.enum(['manual', 'bounded-unattended']).optional(),
      avatarPresetId: z.string().min(1).max(100).default('mint-bunny'),
    }).strict(),
  },
  {
    name: 'update_profile',
    description: 'Edit an execution profile. expectedVersion must equal profile.version from get_profile or ' +
      'list_profiles. A config change (harness, provider, model, effort, command, limits) bumps the bound revision ' +
      'that new runs record; a name, avatar or disabled change does not. null removes a command, maxAccessMode ' +
      'or maxAttendance override.',
    input: z.object({
      profileId: id,
      expectedVersion: z.number().int().nonnegative(),
      name: z.string().min(1).max(200).optional(),
      avatarPresetId: z.string().min(1).max(100).optional(),
      harnessId: z.string().min(1).max(200).optional(),
      providerRef: z.string().max(200).optional(),
      modelId: z.string().max(200).optional(),
      reasoningEffort: z.string().max(100).nullable().optional(),
      command: z.array(z.string().min(1).max(4096)).min(1).max(32).nullable().optional(),
      maxAccessMode: z.enum(['read-only', 'workspace-write']).nullable().optional(),
      maxAttendance: z.enum(['manual', 'bounded-unattended']).nullable().optional(),
      disabled: z.boolean().optional(),
    }).strict(),
  },
  {
    name: 'copy_profile',
    description: 'Duplicate an execution profile under a new name. Retries with the same requestId and ' +
      'identical input return the copy already made.',
    input: z.object({
      requestId: id.describe('Fresh unique ID per intended copy; reuse it to retry a lost response'),
      profileId: id,
      name: z.string().min(1).max(200),
    }).strict(),
  },
  {
    name: 'list_executors',
    description: 'List harness executors: resolved program path, its source, and a launch check that runs only the CLI version flag. Never opens a session or sends a model request.',
    input: z.object({ harnessId: id.optional() }).strict(),
  },
  {
    name: 'probe_executor',
    description: 'Probe one harness executor stage by stage: resolve the program, run its version flag, open a capability session for the model catalog, and resolve a requested modelId and reasoningEffort against it. '
      + 'With live: true exactly one real model request is sent; every other stage never sends a prompt. Ambiguous model matches return candidates instead of guessing.',
    input: z.object({
      harnessId: id,
      modelId: z.string().max(512).optional(),
      reasoningEffort: z.string().max(64).optional(),
      providerRef: z.string().max(256).optional(),
      command: z.array(z.string().min(1).max(4096)).min(1).max(32).optional(),
      live: z.boolean().default(false),
    }).strict(),
  },
  {
    name: 'check_profile',
    description: 'Probe the executor configured on a profile and report a readiness status plus the stage-by-stage report. With live: true exactly one real model request is sent; without it no prompt is ever sent.',
    input: z.object({ profileId: id, live: z.boolean().default(false) }).strict(),
  },
  {
    name: 'get_scheduler',
    description: 'Show scheduler capacity settings and live counts; pass projectId to also get per-issue ' +
      'dispatch decisions for that project.',
    input: z.object({ projectId: id.optional() }).strict(),
  },
  {
    name: 'update_scheduler',
    description: 'Edit scheduler capacity. expectedVersion must equal scheduler.version from get_scheduler. ' +
      'profileLimits and providerLimits merge by key and a null value removes a limit. Lowering a cap never ' +
      'cancels running work; it only stops new claims.',
    input: z.object({
      expectedVersion: z.number().int().nonnegative(),
      globalMaxActive: z.number().int().positive().optional(),
      profileLimits: z.record(z.string(), z.number().int().positive().nullable()).optional(),
      providerLimits: z.record(z.string(), z.number().int().positive().nullable()).optional(),
    }).strict(),
  },
  {
    name: 'status',
    description: 'Compact work overview: one row per issue with status, blocker, classified failure, ' +
      'suggested next actions, the latest run summary (requested vs reported model) and delivery, ' +
      'plus per-status counts and scheduler capacity. scope open hides completed and cancelled work; ' +
      'pass the returned nextCursor as cursor for the next page. Durable events stay in get_transcript.',
    input: z.object({
      projectId: id.optional(),
      scope: z.enum(['open', 'all']).default('open'),
      cursor: z.string().max(1024).optional(),
      limit: z.number().int().min(1).max(50).default(20),
    }).strict(),
  },
  {
    name: 'get_delivery_file',
    description: 'Read one file from a frozen delivery in full, up to 8 MiB. Returns the frozen bytes ' +
      'as UTF-8 text or base64 (binary content is always returned as base64, whatever was requested), ' +
      'plus the pre-run baseline identity when one exists. Deleted files return content: null. ' +
      'For larger files use GET /api/v1/deliveries/:id/files/:path.',
    input: z.object({
      issueId: id,
      deliveryId: id.optional().describe('Defaults to the accepted or latest delivery'),
      path: z.string().min(1).describe('Delivery-relative POSIX path'),
      encoding: z.enum(['utf8', 'base64']).default('utf8'),
    }).strict(),
  },
] as const

export type AgentToolName = (typeof AGENT_TOOLS)[number]['name']
