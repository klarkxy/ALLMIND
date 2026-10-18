# ADR 0003：主 Agent 管理面与审批规范化

状态：采用，2026-10-13。修订 ADR 0002 §2（「面向 Agent 的操作约十个」扩展为完整管理工具表）与 `api-contract.md`「项目创建、Profile 编辑、能力探测、全局容量仅限本机操作者」一句。

## 背景

ADR 0002 把主 Agent 定为第一调用方，但当时它能做的只有派单、等待、验收、评价：建项目、建 Profile、探测执行器、处理审批上下文、看全局状态都要回到网页。本机主 Agent 与网页操作者同样在本机、同样可信，没有理由把管理能力锁在 UI 里。本 ADR 固定由此扩展出的管理面与配套规则。

## 决定

### 1. 管理主体

- 管理者 = 本机操作者（loopback 浏览器会话，`kind: 'browser'`）或本机主 Agent（`agent-token` 持有者，`kind: 'agent'`）。二者在项目、Profile、执行器、调度器管理上同权。
- 项目作用域令牌与 worker 令牌永远不能管理：所有全局操作都要求 `projectIds === null`，作用域令牌天然不满足，无特判、无后门。
- 存储策略查询、令牌管理、服务关闭仍仅限本机操作者（`kind === 'browser'`）。
- HTTP 侧不接受伪造 Origin：带 `Authorization` 的请求按凭证身份处理，永不视为本机操作者。

### 2. 幂等与并发

- `create_project`、`create_profile`、`copy_profile` 以 `requestId` 为幂等键，作用域为全局（`project_id = ''`）；同键同体重放返回原实体，同键异体返回 `idempotency_conflict`。
- 并发重复创建在序列化注册队列内复查幂等结果，不会退化成 `target_overlap`。
- 行级乐观锁：`Project.version`、`Profile.version` 每次写入递增，`expectedVersion` 不匹配返回 `version_conflict`（409）。Profile `revision` 只在配置（harness、provider、model、effort、command、maxAccessMode、maxAttendance）变化时递增；Run 与 Evaluation 绑定领取时的 revision，配置改名、改头像、禁用不动 revision。调度器 `expectedVersion` 同理。
- 项目只归档不删除（`archive_project`，历史保留）；`rootPath`/`targetBranch` 修改与归档在有 live Run 时拒绝 `project_busy`；归档项目拒绝新派发（decision `archived`），不取消在途 Run。

### 3. 执行器发现与能力探测

- `list_executors` 逐个报告每个 harness 的程序解析（`resolveCliProgram`：`configured`/`default`/`fallback`/`pinned` 来源）与启动检查（`versionArgs`，默认 `['--version']`，grok 为 `['--no-auto-update','--version']`）。
- `probe_executor` 分级：`program found → launch（只跑 version flag）→ session（ACP initialize + session/new）→ model selection（目录匹配）→ live request`。只有显式 `live: true` 的最后一段会发送恰好一次真实模型请求（`Reply with the single word OK.`）；其余阶段永不发 prompt。
- 探测串行排队，超过 8 个排队返回 `probe_busy`（409）。探测进程走与 Run 相同的托管进程范围：关闭必须确认退出，未确认按 `range_unconfirmed`（503）围栏。
- 模型匹配：`exact`（命中 modelId 或 wire）→ 采用；`unique`（唯一部分匹配）→ 采用；`ambiguous` → 返回候选，绝不猜测；`none` → 附至多 10 条建议后失败。用户指定的模型/强度从不被静默替换。MiniMax 的 `m:<prov>:<model>:u|v:<variant>` 解码为 `provider/model` 与 `provider/model#variant`；ZCode 的 `provider\model` 与 `provider/model` 等价。
- DSH 打包版本探测固定为 pinned 条目（版本即 DSH_VERSION，launch `skipped`）；Antigravity/Codex print 无 ACP 会话，session 记 `not_applicable`，live 记 `unsupported`。
- 探测缓存（每 harness+command 的可执行文件检查、每 Profile 的 lastCheck）仅存内存，不持久化，重启后按需重新探测。

### 4. 审批规范化与工单作用域

- 权限请求的目标路径按序来自：`locations`；结构化 `rawInput` 键（`path`、`file_path` 等顶层键、`paths`/`files` 数组、`edits`/`changes` 对象）；`tool_call`/`tool_call_update` 内容中的 ACP `diff` 条目路径（`content.diff`）；`tool_call` 内容文本拼出的完整 JSON 参数对象（`content.<key>`，键表与 `rawInput` 相同——Kimi Code 即以累积 JSON 文本逐段推送参数）。可靠性规则：只接受一次完整解析成功的纯 JSON 对象；未完成片段、非对象 JSON 与 `title` 等自由文本永不作为证据。`rawInput` 存在时不再读取内容流证据。相对路径按规范化的 Run 工作区根解析。
- `locations` 与 `rawInput` 路径不一致 → `conflicting`，按无法判定处理；写类请求无路径证据 → 无法判定；`kind` 为 `other` 或未提供且同时具备路径与内容类键时推断为 `edit`，绝不推断 `execute` 或 `read`。
- `readOnlyPaths` 命中 → 拒绝；非空 `ownedPaths` 之外的工作区内写 → 无法判定（人工值守上报，有界无人值守拒绝）；工作区外的写一律拒绝。
- 上报的问题携带完整 `context`：归一化路径及其 scope 分类（`owned`/`outside_owned`/`read_only`/`unrestricted`/`outside_workspace`/`run_tmp`）、`pathStatus`、命令文本（execute，≤2000）、写内容摘要（≤400）、`ticketScope`、规则原因、选项、创建与过期时间。`wait`/`check` 直接返回，无需 `get_transcript`。
- 规则判定记 `run.permission_decision`（`source: 'rule'`）；Agent/操作者回答记 `source: 'agent'`/`'operator'`；超时记 `source: 'timeout'` 并选 `reject_once`。Run 结束后过期的 question id 回答返回 `run_not_live`/`question_not_found`，不影响其他 Run。

### 5. 失败分类与紧凑状态

- 失败按诊断与 stderr 尾部规则分类：`range_unconfirmed`、`executor_missing`、`auth_required`、`model_ambiguous`、`model_unavailable`、`effort_unsupported`、`quota_exceeded`、`provider_unavailable`、`timeout`、`executor_start_failed`、`delivery_rejected`、`service_interrupted`、`worker_exit`、`environment_blocked`、`unknown`，附 `retryable` 与 `nextAction`。
- ALLMIND 不自动重试。重试是主 Agent 的显式动作（`rework`）；分类只给建议。
- `status` 给出紧凑工单视图：状态、阻塞原因与详情、失败分类、建议动作、当前/最近 Run 摘要（请求 vs 客户端回报的模型、`run.executor` 版本、退出确认，`usage` 恒为 `null`）、最近交付摘要、分页游标与全量计数。`check`/`wait` 返回同一套扩展字段。
- `get_delivery_file` 读取冻结交付文件全文（≤8 MiB，超限返回 `file_too_large` 并指向 `GET /api/v1/deliveries/:id/files/:path`；二进制强制 base64；deleted 文件 `content: null` 附基线哈希），与 `get_result(path)` 的 128 KiB 预览互不相同。

### 6. 迁移

- schema v9 增加 `projects.version`、`projects.archived_at`、`profiles.version`；旧库打开时版本默认为 1。Web 前端已改为随编辑请求发送 `expectedVersion`。

## 保持的不变量

- 作用域令牌与 worker 令牌不能管理；无 Origin 伪造通道。
- 只有显式 `live` 探测发送模型请求；非 live 检查永不发 prompt。
- 进程范围退出必须可确认；未确认即围栏，重启不解锁。
- 凭据不写入 Profile、工单、日志、交付或审批上下文（一律脱敏）。
- 主 Agent 仍是验收、应用与评价的主体；ALLMIND 不写目标项目。
