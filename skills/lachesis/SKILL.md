---
name: lachesis
description: Dispatch coding tickets to Lachesis workers and review their frozen deliveries through the Lachesis MCP tools or the `lachesis` CLI. Use when the user mentions Lachesis, asks to send work to a Lachesis profile or worker, or asks to check, answer, accept, rework, or rate a Lachesis ticket.
---

# Working with Lachesis

Lachesis is a local, persistent ticket system for coding workers. You are the main agent: you write the ticket, answer what the worker cannot decide, review the delivery, apply it to the project yourself, and rate it. Workers run in separate copies of the project. Their supported Lachesis interface is read-only and scoped to their project; management and target-project application remain yours. Trusted-host execution is not an OS security boundary against a hostile worker. Lachesis records work so a human can watch and step in from its web page.

## Reaching Lachesis

The service must already be running (`pnpm start` in the Lachesis repo; default `http://127.0.0.1:47831`). Use whichever entry point is available; they expose the same tools with the same arguments.

- **MCP tools** (`list_projects`, `dispatch`, `wait`, ...). Register the stdio shim as an MCP server: command `node <lachesis-repo>/apps/cli/dist/main.js mcp` (or `lachesis mcp` if the CLI is on PATH). It reads the local agent token from the Lachesis data directory; no configuration is needed.
- **CLI** when MCP is not loaded or misbehaves: `lachesis <tool> [issueId] [--flags]` (or `node <lachesis-repo>/apps/cli/dist/main.js ...`). Output is JSON on stdout. Exit codes: 0 ok, 1 tool error (JSON on stderr), 2 usage error, 3 service not running or token missing. `lachesis <tool> --help` lists flags; structured arguments such as `answers` go through `--input '<json>'`.
- **HTTP**: `POST /api/v1/agent/<tool>` with `Authorization: Bearer <token>`, where the token is the content of `<data-dir>/agent-token`.

Exit code 3 means start the service; do not retry in a loop and do not open the Lachesis database yourself.

## Workflow

1. **Pick a target.** `list_projects` shows registered projects; `dispatch` also accepts an absolute path inside a project. `list_profiles` shows workers (CLI, model, effort). Omit `profileId` to let the scheduler choose.
2. **Dispatch** one self-contained ticket: `title`, a `description` that states the task, the constraints and everything the worker needs to know, and `acceptanceCriteria` as checkable statements. Always pass a fresh UUID `requestId`; if the response is lost, repeat the call with the same `requestId` and the same body to get the same ticket instead of a duplicate. Use `ownedPaths` to limit the files the worker may change and `dependsOn` for ordering between tickets.
   - Use `search_issues({ projectId, query })` to find related work. Add `relatedIssues: [{ issueId, deliveryId? }]` (max 20) to a new ticket; omitted delivery IDs are pinned once to the accepted/latest delivery, and null records an issue-only reference. References do not block scheduling or apply files. Use an ordinary rework for the same unaccepted objective; use a linked new ticket for a later change to applied work.
   - Fresh runs receive a handoff under `.lachesis-refs/.context/`: previous frozen report, all prior operator comments/run messages/answered questions, and explicitly linked ticket snapshots. The worker can search and read live same-project tickets with the supplied `read.mjs` helper. Do not forward the main-agent token. Follow context `nextOffset` with its `sha256` as `expectedSha256`; restart a section after `context_changed`. Historical permission answers are not grants for a new run.
   - Workers cannot browse the web or read outside their workspace. Give them material two ways, alone or together: `references` lists absolute paths (files or directories outside the project, such as a sibling repo or a spec folder) the worker may read but not change; `attachments` copies content into the worker's workspace under `.lachesis-refs/`, either inline (`{ name, content }`) or from a local file (`{ name, sourcePath }`). Use references for anything large or that you might forget to copy; use attachments for notes, logs or excerpts you prepared. Attachments never appear in the delivery.
   - Codex CLI and Antigravity profiles need `attendance: "bounded-unattended"`; otherwise leave the default.
3. **Wait.** Loop `wait` until `done` or `needsInput`. A timeout (`timedOut: true`) is not a failure; call `wait` again. Keep `timeoutSec` below your host's tool timeout (30 is safe everywhere; up to 600 is allowed). `check` is a non-blocking snapshot.
4. **Answer** when `needsInput` is true: each entry in `pendingQuestions` is a permission or a question from the worker. Read `items[].text`, choose an option id from `items[].options` (labels in `optionLabels`), and call `answer` with `answers: { <itemId>: <optionId> }`. Reject actions that reach outside the ticket's scope. Unanswered requests eventually time out on their own; do not leave them pending on purpose.
5. **Review.** When `status` is `awaiting_review`, call `get_result` for the summary, the worker's final response and the changed files; call it with `path` to compare one file before and after. If something looks off, `get_transcript` shows what the worker did. Never trust the worker's own claims; check the files.
6. **Decide.**
   - Good: apply the changes to the real project yourself (write the files from `get_result`, then build and test as you normally would), then `accept` with `applied: true`. In a git project, commit to the target branch first and pass that commit as `revision`; Lachesis checks it is on the branch. If you accept before applying, call `mark_applied` once the change has landed. Tickets that `dependsOn` this one wait until it is applied (or its delivery changed no files), so their workspaces start from your applied result.
   - Needs changes: `rework` with concrete instructions; the worker continues from its frozen delivery. On a `failed` ticket, `rework` retries with your instructions.
   - Extra guidance while the worker is still running: `send`.
   - No longer wanted: `cancel`.
7. **Rate** with `evaluate` (`score` 1–5, short `comment`) once you have judged the result. Ratings feed the profile's track record; rate the ticket outcome, not the effort.

## Rules

- One ticket, one coherent change. Split large work into several tickets with `dependsOn` rather than one sprawling ticket.
- You own acceptance and the real project. Lachesis never writes to the project for you.
- Do not dispatch a ticket for work that is faster to do yourself than to describe.
