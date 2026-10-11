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
| `GET /issues?projectId=&status=&cursor=` / `POST /issues` | paged `Issue` list with `applicationStatus` for the latest candidate of its currently accepted delivery, or `null` / `CreateIssueInput` |
| `GET /deliveries/:id/review?path=` | `delivery.read` plus project scope; manifest-member comparison from frozen input and result: `{ path, kind, before, after, binary, truncated, unavailableReason }`; content above 128 KB per side is omitted and marked; historical files without an immutable per-file baseline cannot be compared |
| `GET /issues/:id` | `{ issue, runs, deliveries, evaluation, applications, questions, comments, checkpoints }` |
| `PATCH /issues/:id/plan` | `{ expectedIssueVersion, dependsOn?, ownedPaths?, readOnlyPaths? }`; only queued/blocked Issues with no previous Run |
| `GET /issues/:id/checkpoints` | immutable unfinished artifacts; never accepted Deliveries |
| `POST /issues/:id/resume` | `{ checkpointId, expectedIssueVersion }`; explicit new Run seeded from a confirmed stopped checkpoint |
| `POST /issues/:id/comments` | `{ text }`; store first, report delivery separately |
| `POST /issues/:id/cancel` | `{ expectedIssueVersion }` |
| `POST /issues/:id/retry` | `{ expectedIssueVersion }`; explicit retry of a failed issue |
| `POST /issues/:id/accept` | `{ deliveryId, expectedIssueVersion }` |
| `POST /issues/:id/rework` | `{ deliveryId, instructions, expectedIssueVersion }` |
| `PUT /issues/:id/evaluation` | `{ runId, deliveryId?, score, comment, expectedIssueVersion }` |
| `POST /issues/:id/integrations` | `{ deliveryId, expectedIssueVersion }`; create a candidate |
| `GET /applications/:id` | `Application` and verification evidence |
| `GET /applications/:id/verification` | bounded redacted `VerificationReport` with exit status, retained output and truncation metadata, or null; apply report takes precedence when present |
| `POST /applications/:id/apply` | `{ expectedTarget }`; explicit local apply |
| `GET /runs/:id` | `Run` and observed execution facts |
| `POST /runs/:id/checkpoint` | freeze failed/cancelled unfinished work only after durable managed-range exit proof; repeated request returns the existing checkpoint |
| `GET /runs/:id/events?after=` | durable observations from that Run |
| `POST /runs/:id/messages` | `{ text }`; returns stored versus delivered state |
| `POST /runs/:id/questions/:questionId/answer` | `{ answers }`; exact pending question only |
| `GET /events?projectId=&after=` | durable event page with monotonic cursor |
| `GET /events/stream?projectId=&after=` | SSE using the same event IDs |
| `GET /deliveries/:id/files/:path` | authorized content-addressed file download |
| `GET /checkpoints/:id/files/:path` | authorized unfinished artifact download; separate identity from Deliveries |

`Idempotency-Key` is required on issue creation, evaluation, integration, and
application requests. A repeated key with the same actor, project, operation,
and body returns the same stored entity at its current state; a different body conflicts. Every state
changing request checks the caller's project and action scope. A stale expected
version returns HTTP 409 with a stable error code. The API never exposes a
filesystem path as an authorization token.

Issue creation accepts optional `ownedPaths` and `readOnlyPaths`: exact relative
file names or directory prefixes ending in `/`, without glob or traversal syntax.
An empty owned list preserves legacy unrestricted scope; read-only paths remain
excluded. This is a scheduling and delivery constraint, not an OS sandbox.
Dependency release still requires the exact accepted file-changing Delivery to
have been applied. Repreparing against a changed target creates a new Application
identity and requires a new explicit apply request; prior verification is not reused.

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

Issue creation, evaluation, integration, and apply require `Idempotency-Key`.
Repeat a key only with the same actor, project, operation, and body. Requests
that send `expectedIssueVersion`, `expectedVersion`, or `expectedTarget` fail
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
