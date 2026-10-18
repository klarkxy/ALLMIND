# @allmind/plugin-domain

ALLMIND 持久领域服务。状态机、代次 CAS、幂等与事件游标都落在 Node 24 内置 `node:sqlite` 上。本包不实现 HTTP、ACP、Git 或 UI。

```ts
import { openDomain } from '@allmind/plugin-domain'

const domain = openDomain({ databasePath: './allmind.sqlite' })
```

打开文件库时会在同一事务里执行迁移，并默认把未结束的 Run 标成 `interrupted`、对应工单回到 `queued`/`blocked`。测试或从进程里再开连接时请传 `recoverInterrupted: false`。

## 公开方法

`openDomain` / `DomainService.open` / `close` / `schemaVersion` / `recoverInterrupted`

| 领域 | 方法 |
| --- | --- |
| Project | `createProject` `getProject` `listProjects` |
| Profile | `createProfile` `getProfile` `listProfiles` `updateProfile` `listProfileRevisions` `listProfileHistory` |
| Issue | `createIssue` `getIssue` `getIssueDetail` `listIssues` `addIssueComment` `markCommentDelivered` `listComments` `cancelIssue` `acceptIssue` `reworkIssue` |
| Evaluation | `evaluateIssue` `listEvaluations` |
| Run | `claimReadyIssue` `bindRun` `markRunRunning` `completeRun` `failRun` `getRun` `listRuns` `addRunMessage` |
| Question | `askQuestion` `answerQuestion` `listPendingQuestions` |
| Delivery | `getDelivery` `listDeliveries` |
| Application | `createIntegration` `getApplication` `getApplicationDetail` `applyApplication` `reportApplicationOutcome` `listApplications` |
| Event | `listEvents` |

操作员与工作者用 `Actor.kind` 区分。工作者不能验收、评价、取消、返工，也不能创建项目/Profile/工单/集成或显式应用。

## 不变量

- 同一 Profile 可同时拥有多条 Run；一张工单同一时刻只有一条有效领取（`runs_one_live` + `generation` CAS）。
- 成功结束的 Run 只把工单推到 `awaiting_review`，不会自动验收。
- 返工保留旧 Run，新领取开新的 `attempt`。
- 评价分数必须是 1–5 的整数。一张工单只有一份当前有效评价，旧修订留存；按 Run 上的 Profile 修订聚合。失败 Run 仍可评价并计入履历。
- 过期代次的交付、失败或提问一律 `late_result`。
- `Idempotency-Key` 按 actor + project + operation + key 复用原文；换 body 则冲突。
- 事件 `sequence` 单调递增，`after` 游标只返回更大的序号。
- 依赖成环时创建或领取失败（`circular_dependency`）。

## 命令

```bash
node --test --experimental-strip-types --test-concurrency=1 --test-reporter spec ./test/domain.test.ts ./test/concurrency.test.ts
npm run check
npm run build
```

## 集成缺口

HTTP 适配、ACP 执行、Git 应用、鉴权与 UI 都不在本包。`applyApplication` 只把候选标成 `applying`，工作区改写由后续适配器用 `reportApplicationOutcome` 回报。
