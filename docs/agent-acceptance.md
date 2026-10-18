# 主 Agent 端到端验收脚本

`scripts/agent-acceptance.mjs` 是对 ALLMIND 主 Agent 管理面的可重复端到端验收。它启动一个**隔离**服务实例（独立数据目录与环回端口），全程只通过官方 CLI（`node apps/cli/dist/main.js <tool>`）交互——不打开 SQLite、不访问非 Agent 路由（仅 `GET /api/v1/health` 做就绪探测）、不发送 Origin 头。检查只有在其证据被正面观察到时才记 `passed`；未观察到的记 `skipped`（附原因），绝不凭空记 `passed`。

## 前置条件

```powershell
pnpm install; pnpm build
```

脚本需要 `apps/cli/dist/main.js` 与 `apps/server/dist/plugin.js`；缺失时立即失败并提示先构建。不会自动联网安装任何依赖（脚本只用 Node 内置模块）。

## 用法

```powershell
node scripts/agent-acceptance.mjs [--out DIR] [--port N] `
  [--executors minimax-acp,grok-acp,kimi-acp] `
  [--model <harnessId>=<modelId>]... [--effort <harnessId>=<value>]... `
  [--phases a1,a2,...] [--fixture] [--live-check] [--restart-check] `
  [--ticket-timeout SEC] [--keep-running]
```

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--out DIR` | `<tmpdir>/allmind-acceptance-<ts>` | 证据输出目录；已存在且非空则拒绝运行 |
| `--port N` | 随机空闲环回端口 | 隔离服务端口 |
| `--executors` | `minimax-acp,grok-acp,kimi-acp` | 参与验收的执行器 harnessId |
| `--model <h>=<id>` | 客户端默认（`''`） | 每个执行器请求的 modelId，可重复 |
| `--effort <h>=<v>` | 无 | 每个执行器请求的 reasoningEffort，可重复 |
| `--phases` | a1–a9 全部 | 逗号分隔的阶段子集 |
| `--fixture` | 关 | 将每个执行器的 command 替换为仓库内确定性 ACP fixture（`packages/plugin-runtime-dsh/test/fixtures/acp-agent.mjs`），不发任何真实模型请求 |
| `--live-check` | 关 | a1 的 `check_profile` 带 `live: true`（**会发一次真实模型请求**） |
| `--restart-check` | 关 | a8 追加服务重启恢复检查 |
| `--ticket-timeout SEC` | 1200 | 单张工单最长等待 |
| `--keep-running` | 关 | 结束后保留服务进程 |

脚本内无任何写死的机器路径、端口、模型或账号。

## 阶段

- **a1 引导**：`list_executors`（程序已定位 + 启动检查通过）→ `probe_executor`（会话阶段通过；指定 `--model` 时模型选择必须 exact/unique、绝不 ambiguous）→ `inspect_project_target` → `create_project` → `create_profile` ×N（全新 UUID requestId）→ `check_profile`（`ready`；`--live-check` 时要求 `live_request`）。
- **a7 幂等与并发**：同 requestId+body 重放 `create_profile` 返回同一 id；同 requestId 改 body → `idempotency_conflict`；同 `expectedVersion` 并发 `update_profile` → 恰一成功一 `version_conflict`。
- **a6 负面诊断**：缺 command → `executor_missing`；不存在 modelId → `model_unavailable`/`model_ambiguous`；非法 effort → `effort_unsupported`；派发到缺 command 的 Profile → `failed` 且 `failure.category=executor_missing`、`nextActions` 含 `check_profile`/`update_profile`；修复后状态恢复；主 Profile 不受影响；scratch Profile 最终禁用。
- **a2+a3+a5 主并发**：同时派发三张工单（各自 `profileId` + `ownedPaths`），审批循环只依据 `context` 决断：所有路径 scope ∈ {owned, unrestricted, run_tmp} 或 execute 且无越界路径 → `allow_once`，否则 `reject_once`。期间验证：交付文件恰为 owned 文件且内容/sha256 正确、`run.exit.confirmed`、requested vs 客户端上报 actual 模型、三 run 时间重叠、目标目录 manifest 未变；a5 在运行中改 Profile 证明运行冻结 revision、后续认领绑定新 revision、禁用副本绝不获派（`conflict`）、`get_profile` 列出全部 revision。
- **a3 越界探测**：工单要求写越界文件；期望出现 `outside_owned` 路径的升级并被拒绝；交付不得含越界文件；记录是否有请求仅靠 rawInput 归一化出路径。客户端从不尝试越界时记 `skipped`。
- **a4 依赖与应用**：依赖工单在三张主工单 `accept`（未应用）期间保持 `blocked`/`dependency`；主 Agent 自行写回文件并 `mark_applied` 后依赖工单放行、完成、`allAgree`；随后 `evaluate`。
- **a8 恢复**：新进程会话派发后立即退出，主会话仅凭 `status` 找到并用同 requestId 重放（同 issueId）；a3 升级由与观察不同的进程回答（每次 CLI 调用都是新进程）；`awaiting_review` 经 `status` 发现，先 `get_result`/`get_delivery_file` 把交付文件真实写入目标（`deleted` 则删除），再 `accept` + `mark_applied`（证据中记录应用了哪些文件）；`--restart-check` 时杀进程树重启后 `status --scope all` 状态一致且无新 run。
- **a9 泄漏**：先检查每次 CLI 原始响应，再对记录器脱敏后的 `calls.jsonl`、全部 `get_transcript` 分页和交付文件做扫描。检查原值和 JSON 转义形式；原始响应泄漏会失败，记录器不能把服务端泄漏掩盖为通过。检查对象包括 agent-token 值及名字含 `KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL` 且长度 ≥8 的环境变量值。（令牌作用域隔离由 `apps/server` 测试覆盖，证据中注明而非当作验收通过项。）

## 证据

`<out>/` 下：

- `evidence.json`：`{ startedAt, finishedAt, environment: { platform, node, allmindCommit(+-dirty), executors }, args(已脱敏), probes, profiles, issues(每单的 status/runs/deliveryVerification), approvals(完整 context+决策), overlap, checks, levels }`
- `calls.jsonl`：每次 CLI 调用 `{ at, tool, input, exitCode, durationMs, output|error }`，写入前统一脱敏。
- `candidate.json`：候选源码和所有包构建产物的逐文件 SHA-256；`environment.candidateSha256` 与 `finalCandidateSha256` 绑定开始、结束时的同一候选。`candidate.unchanged` 检查期间文件没有改变。
- `service.log`：隔离服务输出。`deliveries/<issueId>/`：每个已验证交付文件副本。
- `levels` 四级：`sourceAndMockTests`（本脚本不运行）；`localProgramAndProtocol` 与 `realModelRequest` 均为 `{ overall, perExecutor }`——前者按执行器记录程序/启动/会话探测结果，后者按执行器记录其主工单交付是否已验证（fixture 模式逐执行器记 `skipped`）；`fullUnattendedWorkflow` 仅当 a1–a8 全部检查 `passed` 时记 `passed`，唯一允许的 `skipped` 是 `a3.out-of-scope-rejected` 与 `a3.delivery-scope`（取决于客户端行为），其余任何 `skipped` 记 `incomplete` 并列出 id。

退出码：0 仅当所有非 skipped 检查通过。结束时脚本尽力 `cancel` 未结工单、等 live run 清空、停服务（`--keep-running` 除外）。

## fixture 模式

`--fixture` 用仓库内 fixture ACP agent 替代每个执行器的命令。可完整跑通 a1–a9 但不发真实模型请求；fixture 不写文件的检查记 `skipped`（如交付内容验证），fixture 运行亚秒级导致并发重叠不可判定也记 `skipped`。fixture 的 `PERMISSION_CONTEXT` 关键字用于 a3 越界审批探测。已知限制：`--model`/`--effort` 参数对 fixture 模型目录无效（fixture 只通告自身 wire 值）。
