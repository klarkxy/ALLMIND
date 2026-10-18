# ALLMIND v1 HTTP contract

This document fixes the HTTP wire surface for the server, the web client, and
external agents. All
HTTP responses use `{ "data": value }` on success and
`{ "error": { "code": string, "message": string, "details"?: unknown } }`
on failure. The public types live in `@allmind/contracts`. Timestamps are ISO
8601 UTC strings; identifiers are opaque. Mutations return the stored record.

## HTTP

All paths below have the `/api/v1` prefix. Project and profile creation are
operator actions. Query results are `{ data: { items, nextCursor } }`.

| Method and path | Input or result |
| --- | --- |
| `GET /health` | readiness and pinned runtime version |
| `GET /session` | probes local-operator access; `{ data: { actor } }` |
| `GET /tokens` / `POST /tokens` / `DELETE /tokens/:id` | list, issue once, or revoke project-scoped bearer tokens |
| `GET /projects` / `POST /projects` | paged `Project` list / `CreateProjectInput`; `Project` carries `version` and `archivedAt` |
| `POST /projects/inspect` | read-only probe of a candidate target: `{ rootPath, kind?, targetBranch? }` → `ProjectTargetInspection` verdicts; manager only (local operator or main agent) |
| `PATCH /projects/:id` | `{ expectedVersion, name?, rootPath?, targetBranch? \| null, verificationCommand? \| null }`; `kind` is immutable; `rootPath`/`targetBranch` changes are refused with `project_busy` while runs are live |
| `POST /projects/:id/archive` | `{ archived, expectedVersion }`; archiving stops new intake and dispatch (`project_archived` on new issue creation, `archived` decision on claims) without touching live runs or history |
| `GET /scheduler?projectId=` | `SchedulerSnapshot`: global/profile/provider occupancy, limits and per-Issue waiting reasons; scoped tokens must select an allowed project |
| `PUT /scheduler` | manager only; `{ expectedVersion, globalMaxActive, profileLimits, providerLimits }`; positive integer limits, missing map entry means no additional limit |
| `GET /projects/:id/dispatch` | durable pause/environment block plus active count and drain completion |
| `PATCH /projects/:id/dispatch` | `{ paused, expectedVersion }`; pausing prevents new claims without cancelling live runs |
| `POST /projects/:id/readiness` | `{ expectedVersion }`; no model request; checks a private isolated work directory and clears its environment block only on success |
| `GET /profiles` / `POST /profiles` | paged `Profile` list / `CreateProfileInput`; `Profile` carries `version` (row) and `revision` (bound config) |
| `POST /profiles/capabilities` | manager only; `{ providerRef, modelId }` probes a prompt-free ACP session and returns available `reasoningOptions` |
| `PATCH /profiles/:id` | partial profile edit plus `expectedVersion` (row CAS) or `expectedRevision` (config CAS) |
| `POST /profiles/:id/copy` | `{ name }`; duplicates a profile under a new name, `Idempotency-Key` supported |
| `GET /executors` | manager only; per-harness `{ harnessId, name, agent, protocol, defaultCommand, versionArgs, program, launch, checkedAt, nextSteps }`; runs only the version flag, never a session or model request |
| `GET /profiles/:id/history` | per-revision score, count, and contributing issue IDs |
| `GET /issues?projectId=&status=&cursor=` / `POST /issues` | paged `Issue` list; each `Issue` carries `applied` (`{ at, revision } | null`) once its accepted delivery is marked applied / `CreateIssueInput` |
| `GET /deliveries/:id/review?path=` | `delivery.read` plus project scope; manifest-member comparison from frozen input and result: `{ path, kind, before, after, binary, truncated, unavailableReason }`; content above 128 KB per side is omitted and marked; historical files without an immutable per-file baseline cannot be compared |
| `GET /issues/:id` | `{ issue, runs, deliveries, evaluation, questions, comments, checkpoints }` |
| `PATCH /issues/:id/plan` | `{ expectedIssueVersion, dependsOn?, ownedPaths?, readOnlyPaths? }`; only queued/blocked Issues with no previous Run |
| `GET /issues/:id/checkpoints` | immutable unfinished artifacts; never accepted Deliveries |
| `POST /issues/:id/resume` | `{ checkpointId, expectedIssueVersion }`; explicit new Run seeded from a confirmed stopped checkpoint |
| `POST /issues/:id/comments` | `{ text }`; store first, report delivery separately |
| `POST /issues/:id/cancel` | `{ expectedIssueVersion }` |
| `POST /issues/:id/retry` | `{ expectedIssueVersion }`; explicit retry of a failed issue |
| `POST /issues/:id/accept` | `{ deliveryId, expectedIssueVersion }` |
| `POST /issues/:id/rework` | `{ deliveryId, instructions, expectedIssueVersion }` |
| `PUT /issues/:id/evaluation` | `{ runId, deliveryId?, score, comment, expectedIssueVersion }` |
| `POST /issues/:id/applied` | `{ revision?, expectedIssueVersion }`; record that the main agent applied the accepted delivery; git projects require `revision` resolving to a commit on the target branch, files projects take none |
| `GET /runs/:id` | `Run` and observed execution facts |
| `POST /runs/:id/checkpoint` | freeze failed/cancelled unfinished work only after durable managed-range exit proof; repeated request returns the existing checkpoint |
| `GET /runs/:id/events?after=` | durable observations from that Run |
| `POST /runs/:id/messages` | `{ text }`; returns stored versus delivered state |
| `POST /runs/:id/questions/:questionId/answer` | `{ answers }`; exact pending question only |
| `GET /events?projectId=&after=` | durable event page with monotonic cursor |
| `GET /events/stream?projectId=&after=` | SSE using the same event IDs |
| `GET /deliveries/:id/files/:path` | authorized content-addressed file download |
| `GET /checkpoints/:id/files/:path` | authorized unfinished artifact download; separate identity from Deliveries |

`Idempotency-Key` is required on issue creation and evaluation requests.
A repeated key with the same actor, project, operation,
and body returns the same stored entity at its current state; a different body conflicts. Every state
changing request checks the caller's project and action scope. A stale expected
version returns HTTP 409 with a stable error code. The API never exposes a
filesystem path as an authorization token.

Issue creation accepts optional `ownedPaths` and `readOnlyPaths`: exact relative
file names or directory prefixes ending in `/`, without glob or traversal syntax.
An empty owned list preserves legacy unrestricted scope; read-only paths remain
excluded. This is a scheduling and delivery constraint, not an OS sandbox.
An `ownedPaths` entry under a directory name the workspace capture excludes
(`out`, `target`, `dist`, `build`, `coverage`, `vendor`, `node_modules`, and the
rest of `EXCLUDED_DIRECTORY_NAMES`) is rejected as `invalid_scope` (400) by
`issue.create` and `issue.plan` for file projects and untracked Git files.
Git files already tracked as regular files on the project's target branch
remain deliverable: an exact path must be tracked there, and a directory scope
must contain at least one such file. Sensitive paths remain excluded.
`readOnlyPaths` are
unaffected — they gate reads, not delivery.
Issue creation also accepts `accessMode` (`'workspace-write'` by default, or
`'read-only'`). Read-only is a permission-rule guard, not a process sandbox:
the worker's `edit`/`delete`/`move` tool requests are denied (`read-only
ticket`), and a read-only run whose delivery would contain file changes fails
without a delivery. `isolationRequirement` accepts only `'trusted-host'` — the
removed `'full'` value is rejected as `invalid_input` on create and plan
update, while an issue stored with it before the upgrade is never rewritten and
waits with dispatch reason `profile_unavailable`.
Issue creation also accepts `references` (at most 20 absolute paths, resolved to
canonical realpaths of files or directories the worker may read but never modify)
and `attachments` (at most 50 named entries, each exactly one of `content` text
or an absolute `sourcePath`; at most 1 MiB each, 8 MiB total). The service reads
attachment bytes at creation and stores them in the data dir; `Issue` exposes
only `attachments` metadata (`name`, `size`, `sha256`), never bytes. Before each
Run starts, attachments are materialized read-only style under the workspace
`.allmind-refs/` directory, which never enters a delivery or checkpoint.

ALLMIND never writes the project target: the main agent applies an accepted
delivery itself and reports it with `POST /issues/:id/applied`. The marker is
`Issue.applied` (`{ at, revision } | null`); re-marking overwrites it. For git
projects the revision must resolve to a commit that is an ancestor of the
target branch — a full SHA is stored — because dependent issues are prepared
from committed history. Reworking an accepted issue clears the marker.
Dependency release requires the dependency to be `accepted` and, when its
accepted delivery changes files, to carry the applied marker; a zero-file
accepted delivery releases dependents immediately.

Capacity counts include starting, running, waiting-for-input, cancelling and
unconfirmed-recovery Runs. Service restart does not establish managed-range exit
proof. Pauses and environment blockers survive restart; client disconnect never
requests cancellation. Project target registrations reject overlapping canonical
directories within this service.

Model text streamed as ACP updates is represented in durable events by update
metadata without raw text, because a credential can be split across chunks.
The finished assistant reply is redacted before becoming Delivery text.

## Local operator and external clients

The service is local-only. Any request without an `Authorization` header is the
local operator when it comes from this machine: the `Host` hostname must be
loopback (`127.0.0.1`, `localhost`, `[::1]`), the peer address must be loopback,
non-GET/HEAD requests must send `Origin` equal to `http://HOST`, and GET/HEAD
requests must not carry a `cross-site` or `same-site` `Sec-Fetch-Site`. These
checks defeat DNS rebinding and cross-origin browser writes. External agents
call the same `/api/v1` routes with `Authorization: Bearer TOKEN`; a bearer
request is never treated as the local operator. `TOKEN` stands for the secret
shown once in Settings. Worker processes never receive it. API credentials are
not emitted in events or logs.

The token is limited to the projects and permission names chosen when it was
created. A missing or revoked token is rejected. A project or permission outside
that grant is rejected. Management — project creation and edits, profile
creation and edits, executor and model capability probes, and global scheduler
capacity — is shared by the local operator and the local main agent (ADR 0003);
global operations require a caller with no project scope, so scoped tokens are
never managers. Storage settings, token management, and service shutdown stay
with the local operator only.

Issue creation and evaluation require `Idempotency-Key`.
Repeat a key only with the same actor, project, operation, and body. Requests
that send `expectedIssueVersion` or `expectedVersion` fail
when the stored value has moved.

Durable events stay on `GET /events` and `GET /events/stream`. Pass `projectId`
and the previous sequence as `after`. The stream uses those same event IDs.
Disconnecting does not cancel a Run. A token that reads events needs
`events.read` and access to that project.

```http
GET /api/v1/issues?projectId=PROJECT_ID HTTP/1.1
Host: 127.0.0.1:47831
Authorization: Bearer TOKEN
```

`PROJECT_ID` must be one of the token's projects. This example needs `issue.read`.

## Agent tools

External main agents have three entry points over one tool set: the HTTP route
`POST /api/v1/agent/<tool>`, the Streamable HTTP MCP endpoint `/mcp`, and the
`allmind` CLI (`apps/cli`, also reachable as `pnpm allmind`). All three call
the same `AgentTools` facade in the server, which validates input against the
shared table `AGENT_TOOLS` in `@allmind/contracts/agent-tools` and composes the
ordinary operations above. Only the server process touches the data directory;
MCP and CLI are stateless HTTP clients.

The agent token is the zero-config credential for these entry points. The
server creates `<dataRoot>/agent-token` on first start (32 random bytes,
base64url, mode `0o600`) and accepts `Authorization: Bearer <agent-token>` on
every route, authenticating as the actor `local-agent`. Scoped tokens also work
on agent and MCP routes; their per-operation permissions apply inside each
tool. Browser-only endpoints (tokens, shutdown, capability probes) still reject
non-browser actors.

| Tool | Input | Result |
| --- | --- | --- |
| `list_projects` | — | `{ items: { id, name, kind, rootPath, targetBranch, version, archivedAt }[] }` |
| `list_profiles` | — | `{ items: { id, name, harnessId, providerRef, modelId, reasoningEffort, disabled, revision, version, lastCheck }[] }` |
| `get_project` | `{ projectId }` | `{ project, dispatch, issueCounts }`: one project, its durable dispatch state (pause/environment block + version) and per-status issue counts |
| `inspect_project_target` | `{ rootPath, kind?, targetBranch? }` | read-only `ProjectTargetInspection`: existence, overlap with registered projects and the data dir, git repository/branch state. Manager only. |
| `create_project` | `{ requestId, name, kind, rootPath, targetBranch?, verificationCommand? }` | stored `Project`; same `requestId`+body replays the original, different body → `idempotency_conflict`; overlap/data-dir/invalid target → 400 `invalid_input`-class errors |
| `update_project` | `{ projectId, expectedVersion, name?, rootPath?, targetBranch? \| null, verificationCommand? \| null }` | stored `Project`; `version_conflict` on stale version, `project_busy` for rootPath/targetBranch while runs are live |
| `set_project_dispatch` | `{ projectId, paused, expectedVersion }` | stored dispatch state; `expectedVersion` is `dispatch.version` from `get_project`, not `project.version` |
| `archive_project` | `{ projectId, archived, expectedVersion }` | stored `Project`; stops new intake/dispatch (`project_archived`), keeps live runs; refused `project_busy` while runs are live |
| `check_project_environment` | `{ projectId, profileId? }` | private-directory readiness probe `{ readiness, dispatch }`; no model request; clears the environment block only on success |
| `get_profile` | `{ profileId }` | `{ profile, revisions, history, activeRunCount, lastCheck }` |
| `create_profile` | `{ requestId, name, harnessId, modelId?, providerRef?, reasoningEffort?, command?, maxAccessMode?, maxAttendance?, avatarPresetId? }` | stored `Profile`; `requestId` replays like `create_project`; DSH harnesses need providerRef+modelId, CLI harnesses may leave `modelId` empty for the client default |
| `update_profile` | `{ profileId, expectedVersion, name?, avatarPresetId?, harnessId?, providerRef?, modelId?, reasoningEffort? \| null, command? \| null, maxAccessMode? \| null, maxAttendance? \| null, disabled? }` | stored `Profile`; a config change bumps `revision`, name/avatar/disabled do not; `version_conflict` on stale version |
| `copy_profile` | `{ requestId, profileId, name }` | the new `Profile`; `requestId` replays the same copy |
| `list_executors` | `{ harnessId? }` | `{ items }` of per-harness executable inspections (program found/missing + version-flag launch). Manager only; never a session or model request |
| `probe_executor` | `{ harnessId, modelId?, reasoningEffort?, providerRef?, command?, live? }` | `ExecutorProbeReport`: staged `program/launch/session/login/modelSelection/reasoning/liveRequest`, `models`, `defaultModel`, `unknownFields`, `nextSteps`. `live: true` sends exactly one real model request; all other stages never prompt. Errors: `invalid_input` (unknown harness), `probe_busy` (409), `service_stopping`/`range_unconfirmed` (503) |
| `check_profile` | `{ profileId, live? }` | `{ profileId, profileVersion, profileRevision, status, verifiedLevel, report }`; `status` ∈ `ready \| disabled \| executor_missing \| not_launchable \| login_required \| session_failed \| model_unavailable \| model_ambiguous \| effort_unsupported \| live_failed`; `verifiedLevel` is the highest passed stage (`none → program → launch → session → model_selection → live_request`) |
| `get_scheduler` | `{ projectId? }` | `SchedulerSnapshot` (settings + live counts; per-issue decisions with `projectId`) |
| `update_scheduler` | `{ expectedVersion, globalMaxActive?, profileLimits?, providerLimits? }` | merge-patch capacity; a null map value removes a limit; lowering never kills runs; `version_conflict` on stale version |
| `dispatch` | `{ requestId, project, title, description, acceptanceCriteria? [], profileId?, profileMode?, dependsOn?, ownedPaths?, references? [], attachments? [], attendance? 'manual' }` | `{ issueId, status, version }`; `project` is a project id or an absolute path inside a registered project root; `profileMode` defaults to `'require'` with `profileId` else `'auto'`; `requestId` is the idempotency key; an `ownedPaths` entry under a capture-excluded directory (`out/`, `dist/`, `build/`, …) fails `invalid_scope` unless it covers deliverable regular files already tracked on the Git target branch; `references` are absolute paths the worker may read (max 20); `attachments` are `{ name, content? \| sourcePath? }` entries copied under `.allmind-refs/` in the run workspace (max 50; issue responses carry metadata only, never bytes) |
| `search_issues` | `{ projectId, query?, cursor?, limit? }` | Same-project summary search (literal substring in title, description, owned/delivered paths or delivery summary); max 50 results, `nextCursor` for continuation. Requires `issue.read`. |
| `get_issue` | `{ issueId, deliveryId?, section?: 'overview' \| 'history', offset?, limit?, expectedSha256? }` | Bounded JSON text window (`text`, `offset`, `nextOffset`, `totalChars`, `sha256`, `capturedAt`, `issueVersion`, `deliveryId`); max 20,000 characters. Requires `issue.read`; follow `nextOffset` with `expectedSha256`, or restart at zero after `context_changed` (409). History includes delivered comments, all run messages and answered questions. |
| `wait` | `{ issueId, timeoutSec? 30 (0–600) }` | `AgentStatus`; returns as soon as the issue finishes or needs input, else polls; `timedOut` means still running |
| `check` | `{ issueId }` | `AgentStatus`, non-blocking |
| `get_result` | `{ issueId, deliveryId?, path? }` | `{ deliveryId, runId, profileId, summary, finalResponse, files, evidence, baseRef, createdAt }` of the latest delivery, or a file review with `path`; `no_delivery` when none |
| `get_transcript` | `{ issueId, runId?, after?, limit? 50 }` | durable event page of the current or named run |
| `answer` | `{ issueId, questionId, answers }` | resolves a pending permission/question; `answers` maps item ids to option ids (e.g. `{ "optionId": "allow" }`) |
| `send` | `{ requestId, issueId, text }` | `{ commentId }`; reaches a live run or the next run's first prompt; retry with the same ID and input returns the original comment |
| `rework` | `{ issueId, instructions, expectedVersion? }` | failed → comment + retry; `awaiting_review`/`accepted` → rework run from the relevant delivery; else `not_reworkable` |
| `accept` | `{ issueId, deliveryId?, expectedVersion?, applied?, revision? }` | accepts the latest delivery of the current run; `applied` or `revision` also records the applied marker (a revision implies applied) |
| `mark_applied` | `{ issueId, revision?, expectedVersion? }` | records that the accepted delivery was applied to the project target; git projects require the target-branch commit |
| `evaluate` | `{ requestId, issueId, score 1–5, comment?, runId?, deliveryId?, expectedVersion? }` | scores the accepted or latest delivery's run; retries return the original evaluation even after the issue changes; a deliberate rating revision needs a new ID; `Evaluation.evaluatorRef` records the caller |
| `cancel` | `{ issueId, expectedVersion? }` | requests cancellation |
| `status` | `{ projectId?, scope: 'open' \| 'all' = 'open', cursor?, limit 1–50 = 20 }` | `{ items, nextCursor, counts, scheduler: { activeRunCount, globalMaxActive, settingsVersion }, generatedAt }`; each item is a compact row `{ issueId, projectId, title, status, version, done, needsInput, pendingApprovals, blocker, nextActions, failure, run, latestDelivery, applied, evaluation, updatedAt }` — `run` is a `RunSummary`, `latestDelivery` caps at the first 20 files with a `truncated` flag and a ≤300-char summary, `evaluation` is `{ score } \| null`. Scope `open` keeps in-flight statuses plus accepted-but-unapplied issues whose accepted delivery changed files; applied, zero-file-accepted and cancelled issues drop out. Scoped tokens see only their projects; an out-of-scope `projectId` is `project_denied`; requires `issue.read` |
| `get_delivery_file` | `{ issueId, deliveryId?, path, encoding?: 'utf8' \| 'base64' = 'utf8' }` | `{ deliveryId, runId, path, kind, size, sha256, encoding, content, baseline, baseRef }`: full frozen bytes up to 8 MiB; binary content is returned base64 whatever was requested; deleted files return `content: null` plus the captured baseline `{ sha256, size }`. Larger files return `file_too_large` (413) pointing at `GET /deliveries/:id/files/:path`. Requires `issue.read` + `delivery.read` |

`expectedVersion` is optional everywhere; the server reads the current issue
version when it is omitted.

`AgentStatus` is `{ issueId, title, status, version, done, needsInput, timedOut,
currentRunId, latestDelivery: { deliveryId, runId, summary, fileCount } | null,
applied: { at, revision } | null,
pendingQuestions: { questionId, runId, items: { id, text, options,
optionLabels, context }[] }[],
blocker: { reason, detail } | null, failure | null, nextActions: string[],
run: RunSummary | null }`. `done` means `awaiting_review`, `accepted`, `failed`,
`cancelled` or `recovery_required`; `needsInput` means an unanswered question
on the current run; `pendingQuestions` lists unanswered questions only.
`applied` is the issue's applied marker. `blocker` is the durable dispatch
decision for `queued`/`blocked` issues (`paused`, `dependency`, `archived`,
`environment`, `profile_unavailable`, `global_capacity`, `profile_capacity`,
`provider_capacity`, `storage_capacity`). `failure` is
`{ category, retryable, nextAction, diagnostic ≤500 chars }` on failed and
recovery-required issues; `nextActions` is a suggested-action ladder
(`answer`, `wait`, `send`, `cancel`, `get_result`, `accept`, `rework`,
`evaluate`, `mark_applied`, `rework`, `check_profile`, `update_profile`,
`set_project_dispatch`, `check_project_environment`, `archive_project`,
`update_scheduler`, `restart_service`).

Escalated permission questions carry `items[].context` (`PermissionContext`):
`{ type: 'permission', issueId, runId, sessionId, requestId, toolCallId,
toolKind, toolKindSource: 'client' | 'inferred' | 'unknown', toolName,
workingDirectory, paths: { raw, source, resolved, relative, scope }[],
pathStatus: 'resolved' | 'missing' | 'conflicting' | 'not_applicable',
pathReason, command, writeSummary: { bytes, preview } | null,
ticketScope: { ownedPaths, readOnlyPaths, accessMode, attendance },
rule: { decision: 'escalate', reason }, options: { optionId, name, kind }[],
createdAt, expiresAt }`. Path `scope` is one of `owned`, `outside_owned`,
`read_only`, `unrestricted`, `outside_workspace`, `run_tmp`; `source` names
the evidence (`locations`, `rawInput.<key>`, `content.diff`,
`content.<key>`); `relative` is the
workspace-relative POSIX form or `null` outside the workspace. Titles and
previews are redacted. Answering a question records a
`run.permission_decision` event with `source` `agent`/`operator`; rule
decisions record `source: 'rule'`; timeouts record `source: 'timeout'`. A
question id answered after its run ended returns `run_not_live` /
`question_not_found` and never reaches another run.

`RunSummary` is `{ runId, attempt, status, profileId, profileRevision,
harnessId, requested: { modelId, reasoningEffort }, actual: { modelId,
wireValue, reasoningEffort, source: 'client_route' } | null, executable:
{ path, version, versionSource } | null, sessionId, startedAt, endedAt,
lastEventAt, exit: { confirmed }, usage }`. `requested` echoes the profile;
`actual` is what the client reported through `run.route` (its own selection,
not the provider's internal backend); `executable` comes from the recorded
`run.executor`/`run.process_facts` facts (`versionSource` `inspected`,
`cache` or `process_facts`); `exit.confirmed` is the managed-range exit proof;
`usage` is always `null` — token usage is never fabricated.

`failure.category` is the first matching rule over the latest run-failure
diagnostic and the stderr tail of its `run.log` events:

| category | retryable | nextAction |
| --- | --- | --- |
| `range_unconfirmed` | no | confirm worker processes are gone, restart the service, retry |
| `executor_missing` | no | install/log in the client or fix the profile command, `check_profile` |
| `auth_required` | no | log the client in outside ALLMIND, `check_profile`, then `rework` |
| `model_ambiguous` | no | set `modelId` to a listed candidate (`update_profile`), `rework` |
| `model_unavailable` | no | `probe_executor` for the catalog, `update_profile`, `rework` |
| `effort_unsupported` | no | pick an advertised effort (`probe_executor`), `update_profile` |
| `quota_exceeded` | yes | wait for the provider limit or lower concurrency, `rework` |
| `provider_unavailable` | yes | retry later with `rework` |
| `timeout` | yes | `rework` with a smaller task or retry |
| `executor_start_failed` | no | `check_profile` to diagnose the client |
| `delivery_rejected` | yes | `rework` with instructions to stay in scope |
| `service_interrupted` | yes | `rework` from the preserved checkpoint or delivery |
| `worker_exit` | yes | `get_transcript`, then `rework` |
| `environment_blocked` | no | `check_project_environment` |
| `unknown` | no | `get_transcript` |

ALLMIND never retries on its own; a retry is an explicit `rework`.

The MCP endpoint at `POST /mcp` registers exactly the tools above. It requires
a Bearer credential (agent token or scoped token) and answers with
`{ data }` or `isError` carrying `{ error: { code, message } }`. The CLI is a
thin client: `allmind <tool> [issueId] [--kebab-flags] [--input JSON |
--input-file PATH|-]`, with tool names in snake or kebab case, flags derived
from each input schema, `allmind help` for usage, and `allmind mcp` as a
stdio-to-`/mcp` shim for stdio-only hosts. The CLI discovers the service from
`ALLMIND_URL` (default `http://127.0.0.1:$ALLMIND_PORT`, port 47831) and the
token from `ALLMIND_TOKEN` or `<dataRoot>/agent-token` (`ALLMIND_DATA_DIR`,
default `<repoRoot>/.allmind`). `dispatch`, `send` and `evaluate` without
`--request-id` generate one and print it to stderr before sending, including
when the response is lost; successful result objects also include that ID.
Retry with the printed ID and identical input. Agent HTTP/MCP callers must
supply `requestId`; a reused ID with a different body returns 409.
File review through `get_result(path)` requires both `issue.read` and
`delivery.read`; summary-only results continue to require `issue.read`.
Exit codes: `0` success (result JSON on stdout), `1` API
error (`{ "error": ... }` on stderr), `2` usage error, `3` service unreachable
or missing token.

## Worker handoff and historical references

Both REST `CreateIssueInput` and agent `dispatch` accept `relatedIssues` (max 20)
as `{ issueId, deliveryId? }[]`. The issue and any selected delivery must belong
to the same project. An omitted delivery ID resolves once, in the creation
transaction, to the accepted delivery or latest delivery; no available delivery
is stored as null. Explicit null always records an issue-only reference. The
resulting `Issue.relatedIssues` IDs never follow later rework. These references
are independent of `dependsOn`, do not block scheduling, and never apply files.

Each Run receives `.allmind-refs/.context/handoff.json`, ordered full history,
the preceding frozen result when reworking, and its linked source snapshots.
The generated `.context` attachment name is reserved. These files are excluded
from deliveries and checkpoints. `Run.inputBinding.handoff` records the snapshot
digest, capture time, delivery IDs, checkpoint ID when resuming, and own-history IDs; editable worker copies
do not redefine the stored source records. History is source material, not a
semantic reconciliation of conflicting instructions. Prior permission answers
do not carry authority into the new Run.

The HTTP composition binds live lookup before starting scheduler admission.
The generated `read.mjs` helper supports `search`, `issue`, `history`, `result`,
and `transcript`; it uses the existing agent HTTP tools with an in-memory token
limited to this project and `issue.read`, `delivery.read`, `run.read`. Tokens
are revoked on completion, failure, cancellation and service shutdown, and do
not survive restart. Credential files are removed during cleanup. Scheduler-only
embedders without a read-access provider receive local context and an explicit
live-lookup-unavailable notice. No cache-expiry timer creates replacement tickets.

These capabilities constrain the supported API/helper. The existing local
operator and trusted-host model is not hostile-process confinement: a process
with unrestricted access to the same host can access local operator interfaces.
