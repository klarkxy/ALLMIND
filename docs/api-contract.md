# Lachesis v1 HTTP contract

This document fixes the HTTP wire surface for the server, the web client, and
external agents. All
HTTP responses use `{ "data": value }` on success and
`{ "error": { "code": string, "message": string, "details"?: unknown } }`
on failure. The public types live in `@lachesis/contracts`. Timestamps are ISO
8601 UTC strings; identifiers are opaque. Mutations return the stored record.

## HTTP

All paths below have the `/api/v1` prefix. Project and profile creation are
operator actions. Query results are `{ data: { items, nextCursor } }`.

| Method and path | Input or result |
| --- | --- |
| `GET /health` | readiness and pinned runtime version |
| `GET /session` | probes local-operator access; `{ data: { actor } }` |
| `GET /tokens` / `POST /tokens` / `DELETE /tokens/:id` | list, issue once, or revoke project-scoped bearer tokens |
| `GET /projects` / `POST /projects` | paged `Project` list / `CreateProjectInput` |
| `GET /scheduler?projectId=` | `SchedulerSnapshot`: global/profile/provider occupancy, limits and per-Issue waiting reasons; scoped tokens must select an allowed project |
| `PUT /scheduler` | browser operator only; `{ expectedVersion, globalMaxActive, profileLimits, providerLimits }`; positive integer limits, missing map entry means no additional limit |
| `GET /projects/:id/dispatch` | durable pause/environment block plus active count and drain completion |
| `PATCH /projects/:id/dispatch` | `{ paused, expectedVersion }`; pausing prevents new claims without cancelling live runs |
| `POST /projects/:id/readiness` | `{ expectedVersion }`; no model request; checks a private isolated work directory and clears its environment block only on success |
| `GET /profiles` / `POST /profiles` | paged `Profile` list / `CreateProfileInput` |
| `POST /profiles/capabilities` | local browser operator only; `{ providerRef, modelId }` probes a prompt-free ACP session and returns available `reasoningOptions` |
| `PATCH /profiles/:id` | partial profile edit plus `expectedRevision` |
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
`.lachesis-refs/` directory, which never enters a delivery or checkpoint.

Lachesis never writes the project target: the main agent applies an accepted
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
that grant is rejected. Project creation, Profile creation and edits, model
capability probes, global scheduler capacity, token management, and service
shutdown stay with the local operator.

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
`lachesis` CLI (`apps/cli`, also reachable as `pnpm lachesis`). All three call
the same `AgentTools` facade in the server, which validates input against the
shared table `AGENT_TOOLS` in `@lachesis/contracts/agent-tools` and composes the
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
| `list_projects` | — | `{ items: { id, name, kind, rootPath, targetBranch }[] }` |
| `list_profiles` | — | `{ items: { id, name, harnessId, providerRef, modelId, reasoningEffort, disabled, revision }[] }` |
| `dispatch` | `{ requestId, project, title, description, acceptanceCriteria? [], profileId?, profileMode?, dependsOn?, ownedPaths?, references? [], attachments? [], attendance? 'manual' }` | `{ issueId, status, version }`; `project` is a project id or an absolute path inside a registered project root; `profileMode` defaults to `'require'` with `profileId` else `'auto'`; `requestId` is the idempotency key; `references` are absolute paths the worker may read (max 20); `attachments` are `{ name, content? \| sourcePath? }` entries copied under `.lachesis-refs/` in the run workspace (max 50; issue responses carry metadata only, never bytes) |
| `search_issues` | `{ projectId, query?, cursor?, limit? }` | Same-project summary search (literal substring in title, description, owned/delivered paths or delivery summary); max 50 results, `nextCursor` for continuation. Requires `issue.read`. |
| `get_issue` | `{ issueId, deliveryId?, section?: 'overview' \| 'history', offset?, limit?, expectedSha256? }` | Bounded JSON text window (`text`, `offset`, `nextOffset`, `totalChars`, `sha256`, `capturedAt`, `issueVersion`, `deliveryId`); max 20,000 characters. Requires `issue.read`; follow `nextOffset` with `expectedSha256`, or restart at zero after `context_changed` (409). History includes delivered comments, all run messages and answered questions. |
| `wait` | `{ issueId, timeoutSec? 30 (0–600) }` | `AgentStatus`; returns as soon as the issue finishes or needs input, else polls; `timedOut` means still running |
| `check` | `{ issueId }` | `AgentStatus`, non-blocking |
| `get_result` | `{ issueId, deliveryId?, path? }` | `{ deliveryId, runId, profileId, summary, finalResponse, files, evidence, baseRef, createdAt }` of the latest delivery, or a file review with `path`; `no_delivery` when none |
| `get_transcript` | `{ issueId, runId?, after?, limit? 50 }` | durable event page of the current or named run |
| `answer` | `{ issueId, questionId, answers }` | resolves a pending permission/question; `answers` maps item ids to option ids (e.g. `{ "optionId": "allow" }`) |
| `send` | `{ issueId, text }` | `{ commentId }`; reaches a live run or the next run's first prompt |
| `rework` | `{ issueId, instructions, expectedVersion? }` | failed → comment + retry; `awaiting_review`/`accepted` → rework run from the relevant delivery; else `not_reworkable` |
| `accept` | `{ issueId, deliveryId?, expectedVersion?, applied?, revision? }` | accepts the latest delivery of the current run; `applied` or `revision` also records the applied marker (a revision implies applied) |
| `mark_applied` | `{ issueId, revision?, expectedVersion? }` | records that the accepted delivery was applied to the project target; git projects require the target-branch commit |
| `evaluate` | `{ issueId, score 1–5, comment?, runId?, deliveryId?, expectedVersion? }` | scores the accepted or latest delivery's run; `Evaluation.evaluatorRef` records the caller |
| `cancel` | `{ issueId, expectedVersion? }` | requests cancellation |

`expectedVersion` is optional everywhere; the server reads the current issue
version when it is omitted.

`AgentStatus` is `{ issueId, title, status, version, done, needsInput, timedOut,
currentRunId, latestDelivery: { deliveryId, runId, summary, fileCount } | null,
applied: { at, revision } | null,
pendingQuestions: { questionId, runId, items: { id, text, options,
optionLabels }[] }[] }`. `done` means `awaiting_review`, `accepted`, `failed`,
`cancelled` or `recovery_required`; `needsInput` means an unanswered question
on the current run; `pendingQuestions` lists unanswered questions only.
`applied` is the issue's applied marker.

The MCP endpoint at `POST /mcp` registers exactly the tools above. It requires
a Bearer credential (agent token or scoped token) and answers with
`{ data }` or `isError` carrying `{ error: { code, message } }`. The CLI is a
thin client: `lachesis <tool> [issueId] [--kebab-flags] [--input JSON |
--input-file PATH|-]`, with tool names in snake or kebab case, flags derived
from each input schema, `lachesis help` for usage, and `lachesis mcp` as a
stdio-to-`/mcp` shim for stdio-only hosts. The CLI discovers the service from
`LACHESIS_URL` (default `http://127.0.0.1:$LACHESIS_PORT`, port 47831) and the
token from `LACHESIS_TOKEN` or `<dataRoot>/agent-token` (`LACHESIS_DATA_DIR`,
default `<repoRoot>/.lachesis`). `dispatch` without `--request-id` generates
one and prints it. Exit codes: `0` success (result JSON on stdout), `1` API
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

Each Run receives `.lachesis-refs/.context/handoff.json`, ordered full history,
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
