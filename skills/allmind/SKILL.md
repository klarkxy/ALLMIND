---
name: allmind
description: Manage and operate an ALLMIND instance as the main agent — register projects, maintain executor profiles, dispatch coding tickets to workers, answer approval questions, review frozen deliveries, apply results and rate them. Use when the user mentions ALLMIND, asks to send work to an ALLMIND worker, or asks to administer, check, answer, accept, rework, or rate an ALLMIND ticket.
---

# Working with ALLMIND

ALLMIND is a local, persistent ticket system for coding workers. You are the main agent: you administer the service, write tickets, answer what the worker cannot decide, review the delivery, apply it to the project yourself, and rate it. Workers run in separate copies of the project; their ALLMIND access is read-only and scoped to their project. The local operator (web page) can watch and step in at any time — it is an observer and takeover channel, not a required step. Management actions (projects, profiles, executors, scheduler) are shared between you and the local operator; scoped worker tokens can never perform them. Trusted-host execution is not an OS security boundary against a hostile worker.

## Reaching ALLMIND

The service must already be running (`pnpm start` in the ALLMIND repo; default `http://127.0.0.1:47831`). Use whichever entry point is available; they expose the same tools with the same arguments.

- **MCP tools** (`list_projects`, `dispatch`, `wait`, ...). Register the stdio shim as an MCP server: command `node <allmind-repo>/apps/cli/dist/main.js mcp` (or `allmind mcp` if the CLI is on PATH). It reads the local agent token from the ALLMIND data directory; no configuration is needed.
- **CLI** when MCP is not loaded or misbehaves: `allmind <tool> [issueId] [--flags]` (or `node <allmind-repo>/apps/cli/dist/main.js ...`). Output is JSON on stdout. Exit codes: 0 ok, 1 tool error (JSON on stderr), 2 usage error, 3 service not running or token missing. `allmind <tool> --help` lists flags; structured arguments such as `answers` go through `--input '<json>'`.
- **HTTP**: `POST /api/v1/agent/<tool>` with `Authorization: Bearer <token>`, where the token is the content of `<data-dir>/agent-token`.

Exit code 3 means start the service; do not retry in a loop and do not open the ALLMIND database yourself.

## Bootstrap an empty instance

1. `list_executors` — which worker CLIs resolve on this machine (`program.status` found, `launch.status` passed with a `version`). For a missing one, `nextSteps` says what to install; `command` on a profile can point at a non-default binary.
2. `probe_executor` per executor you plan to use — staged program/launch/session/model-selection report plus the advertised `models` catalog and `defaultModel`. Never pass `live: true` unless the user accepts one real model request; every other stage never prompts.
3. `inspect_project_target` with the absolute path (and `targetBranch` for git) before registering.
4. `create_project` (`requestId` = fresh UUID, `name`, `kind`, `rootPath`, `targetBranch?`).
5. `create_profile` per worker (`requestId`, `name`, `harnessId`, `modelId`, `reasoningEffort?`, optional `command`/`maxAccessMode`/`maxAttendance`). Use a `modelId` from the probe catalog exactly as reported (`provider/model` or `provider/model#variant`); leave it empty for the client default.
6. `check_profile` — expect `status: 'ready'`; without `live` the `verifiedLevel` `session`/`model_selection` already proves program+protocol. Use `live: true` only when the user accepts the one real request it sends.

## Dispatch and loop

- Dispatch self-contained tickets: `dispatch` with a fresh UUID `requestId`, `title`, `description` (task + constraints + everything the worker needs), `acceptanceCriteria`, `profileId`, and `ownedPaths` to bound what it may change. Capture-excluded directories (`out/`, `dist/`, `build/`, `coverage/`, `target/`, `vendor/`, `node_modules/`, …) reject new files as `invalid_scope`; regular files already tracked on the Git target branch remain deliverable, including directory scopes containing them. Sensitive paths stay excluded. Use a neutral directory like `deliverable/` for new outputs. `dependsOn` orders tickets, `references`/`attachments` feed it read-only material. Dispatch several tickets at once — the scheduler runs them concurrently within `get_scheduler` capacity. A lost response is replayed by repeating the call with the same `requestId` and identical body.
- Loop with `status` (`scope: 'open'`) for the overview and `wait`/`check` per issue. `wait` returns when the issue finishes or needs input; `timedOut` is not a failure. Each row carries `blocker`, classified `failure`, suggested `nextActions`, a `run` summary and pending-question count.

## Approvals

Workers ask permission through pending questions. Decide from `pendingQuestions[].items[].context` only — never from the worker's own claim:

- Allow only when `context.pathStatus === 'resolved'` and every `context.paths[].scope` is `owned`, `unrestricted` or `run_tmp`, or when `toolKind === 'execute'` with a `command` present and no path outside the workspace. The target text and the options are in the same context (`options[].kind` picks `allow_once`/`reject_once`).
- Reject anything `conflicting`, `missing`, `outside_workspace`, `outside_owned` or `read_only` relative to the ticket scope — rework with clearer instructions if the work was legitimate.
- Answer via `answer` (`{ questionId, answers: { optionId: <optionId> } }`). Your decision is recorded as a `run.permission_decision` with `source: 'agent'`; unanswered questions reject themselves after a timeout.

## Failures

`check`/`status` rows carry `failure.category`, `retryable` and `nextAction`. Act on the category: `executor_missing`/`executor_start_failed` → fix or install the CLI then `check_profile`; `auth_required`/`login_required` → the user logs the CLI in outside ALLMIND; `model_unavailable`/`model_ambiguous`/`effort_unsupported` → `probe_executor` the catalog and `update_profile` to a listed candidate — never substitute a user-specified model yourself; `quota_exceeded`/`provider_unavailable`/`timeout`/`worker_exit` are retryable → `rework` when sensible. `range_unconfirmed` needs a service restart. Never blind-retry-loop: fix the cause first, then `rework`. `get_transcript` holds the durable detail.

## Review, apply, rate

- `get_result` gives summary, final response and file list (with `path` for a before/after preview); `get_delivery_file` returns full frozen bytes (≤8 MiB, base64 for binary, `content: null` for deletions with baseline hashes). Never trust the worker's claims — check the files and verify the numbers yourself.
- Apply the changes to the real project yourself, then `accept` (`applied: true`, or `revision` on git: commit to the target branch first — ALLMIND checks it is an ancestor). If you accepted before applying, `mark_applied` later. Dependents unblock once their dependency is accepted and applied (or its delivery changed no files).
- `evaluate` (`requestId`, `score` 1–5, `comment`) once you judged the outcome; keep the same ID+input for retries, a new ID for an intentional revision.

## Maintenance

- `get_profile` shows bound revisions and history; `update_profile` takes `expectedVersion` (row CAS) — config changes bump `revision`, and runs in flight keep the revision they claimed. `disabled: true` stops new assignments. `copy_profile` duplicates.
- `get_scheduler`/`update_scheduler` manage capacity (`expectedVersion`; `profileLimits`/`providerLimits` merge-patch, `null` deletes a key). Lowering a cap never kills running work.
- `set_project_dispatch` pauses claims without cancelling runs; `archive_project` stops intake for good (`project_busy` while runs are live). `check_project_environment` clears environment blocks after the cause is fixed.

## Recovery

After your own restart or a lost response: call `status` first — in-flight work, pending approvals (`needsInput`, `pendingApprovals`) and finished deliveries are all listed with `nextActions`. Replay a dispatch by repeating the same `requestId` and body — you get the original issue back, not a duplicate. Never re-dispatch on suspicion; look it up first.

## Rules

- One ticket, one coherent change. Split large work into several tickets with `dependsOn` rather than one sprawling ticket.
- You own acceptance and the real project. ALLMIND never writes to the project for you.
- Do not dispatch a ticket for work that is faster to do yourself than to describe.
- No model request is made unless you pass `live: true` on a probe or dispatch a real ticket.
