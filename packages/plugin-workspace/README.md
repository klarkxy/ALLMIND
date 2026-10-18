# @allmind/plugin-workspace

Isolated Run workspaces, immutable delivery artifacts, real Git three-way
integration, and explicit local apply. The host service maps HTTP onto
this module; this package does not serve HTTP, persist a database, speak ACP,
or render UI.

Worker file editing stays in dsh. This package only prepares a directory,
freezes what the worker left behind, merges it, and applies it when asked.

## Why Git and Node, not a merge library

Non-trivial capabilities were checked against what is already in this
monorepo and in Node 24 before anything was reimplemented:

| Need | Installed / available | Choice |
| --- | --- | --- |
| Three-way merge | Git 2.46 (`merge`, `merge-tree --write-tree`) | Native `git merge` in an independent worktree so verification runs on a real tree. No `simple-git` / `isomorphic-git` (not installed; would re-host merge). |
| Ignore rules | Git `check-ignore` | Same, including a throwaway `GIT_DIR` for ordinary directories. |
| Process launch | Node `child_process.spawn` | Argv arrays only, `shell: false`, `windowsHide: true`. Not a concatenated command string. `dsh-subprocess` stays with the ACP runtime. |
| Hashing / copy | `node:crypto`, `fs.cp`, `fs.promises` | Content-addressed blobs with `wx` so an existing hash is never overwritten. |
| Worker liveness | `process.kill(pid, 0)` plus caller `rangeExited` | Freeze will not run on an empty proof. |

## Host adapter

`Workspace.create({ storeRoot })` is the entry. IDs are opaque and supplied
by the server (see `@allmind/contracts`). Paths are never authorization
tokens.

| Host moment | Call | Contract fields |
| --- | --- | --- |
| Start a Run | `prepareRun({ runId, kind, projectRoot, targetBranch })` | `Run.workspacePath`, `Run.baseRef`. Git: detached worktree at the selected local branch's commit. Files: independent snapshot (`baseline/` + `work/`). |
| Worker has exited | `freezeDelivery({ runId, deliveryId, worker })` | `Delivery.files`, `Delivery.manifestSha256`. New / modified / deleted / binary / untracked; gitignored and sensitive configs (`.env`, `credentials.json`, keys, `.dsh/`, …) are dropped. Blobs live under `storeRoot/blobs/`. |
| `GET /deliveries/:id/files/:path` | `readDeliveryFile(deliveryId, path)` | Content-addressed bytes; posix relative path, no `..`. |
| `POST /issues/:id/integrations` | `integrate({ applicationId, deliveryId, projectRoot, targetBranch, verificationCommand })` | `Application.status` `conflict` \| `ready` \| `failed`, `expectedTarget`, `resultTarget`, `diagnostic`, plus `Evidence`. Latest local target, independent integration worktree, real `git merge`. A textually clean merge still runs `verificationCommand`. Conflicts keep the candidate tree. |
| `POST /applications/:id/apply` `{ expectedTarget }` | `apply({ applicationId, expectedTarget, verificationCommand })` | Git: HEAD must still be `expectedTarget` and the work tree must be clean; previous HEAD is stored at `refs/allmind/rollback/<id>`. Files: each touched path's current hash must equal the integrate-time "ours" hash; backup + jsonl log; restore on failure. External edits are not overwritten. Verify-after-apply failure rolls back (`failed`) or `recovery_required` if restore fails. |

`kind` is `Project.kind` (`git` \| `files`). `verificationCommand` is the
project string (or argv). Pipes and redirections are rejected; the command
is spawned as argv.

Do not pass live credentials. Git is invoked with `GIT_TERMINAL_PROMPT=0`
and `commit.gpgsign=false` for ALLMIND-authored delivery/merge commits.
Apply fast-forward uses the operator's repository as-is.

### Worker stop proof

```ts
await workspace.freezeDelivery({
  runId,
  deliveryId,
  worker: {
    rangeExited: outcome.rangeExited, // from @allmind/plugin-runtime-dsh
    pid: childPid,                    // signal 0 must fail
    confirm: async () => handle.state === 'closed',
  },
})
```

Every provided check must pass. An empty object is `worker_unproven`.

### Apply body

Send the candidate's `expectedTarget` back. A different value is a target
change, not a silent apply.

## Layout

```
storeRoot/
  blobs/ab/<64-hex>          immutable
  runs/<runId>/work          worker cwd
  runs/<runId>/baseline      files kind only
  deliveries/<id>/manifest.json
  integrations/<id>/work     merge candidate
  apply/<id>/backup|apply.jsonl|previous.json
```

Git objects for a delivery are `commit-tree` + `refs/allmind/deliveries/<id>`
in the project repository so `git gc` cannot drop them. Ordinary directories
reuse Git only inside the integration sandbox.

## Windows

spawn argv (no `cmd /c` string), `windowsHide`, `.exe/.cmd` fallback for
verification programs, `fs.rm` retries, posix paths in manifests, Git for
Windows `git.exe` on PATH.
