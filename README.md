# ALLMIND

ALLMIND 是本机运行、可供人审查的 Agent 工作台。主 Agent 通过 HTTP、MCP 或 CLI 派发工单，使用 DeepSeek Harness、Grok Build、Kimi Code、Cursor、Claude Code、OpenCode、Devin CLI、ZCode、MiniMax Code、Antigravity 或 Codex CLI 执行；每个 Run 使用独立工作区和会话。ALLMIND 冻结交付物，主 Agent 负责验收、集成到目标项目和评价，人可在网页中观察或代答。支持 Git 项目和普通目录项目，ALLMIND 自身不写目标项目。

## 启动

需要 Windows、Node.js 24.16 或更新版本、pnpm 10.29.2；Git 项目还需要可用的 Git。

```powershell
pnpm install
pnpm build
pnpm start
```

在浏览器打开 `http://127.0.0.1:47831`，无需配对。本机同源浏览器请求作为操作者访问，服务仅监听回环地址。可在启动前设置 `ALLMIND_PORT` 和 `ALLMIND_DATA_DIR` 更改端口及数据目录。

## 使用流程

1. 创建项目，选择 Git 仓库或普通目录。Git 项目可指定目标分支；普通目录无需分支。
2. 创建 Profile，选择执行器。DSH 填写供应商引用和模型；其他 CLI 的模型可以留空使用默认。思考强度默认由供应商或 CLI 决定。需要自定义强度时，点击「检查可用强度」，界面只列出该模型支持的选项。Profile 不保存凭据。DSH 其他供应商按 [运行时契约](docs/runtime-contract.md) 在数据目录的 `dsh/cordis.patch.yml` 中配置，并在启动时显式提供凭据；其他 CLI 复用本机登录。模型和思考强度在请求前核对，不支持的组合明确失败。
3. 创建工单，写明任务及验收标准，选择 Profile。工单被领取后，所选执行器在独立目录中执行。并行 Run 不直接改动目标项目。CLI 的模型可以留空使用已安装 CLI 的默认值，登录在 CLI 中完成；可选命令路径用于指定本机已安装的程序。接入方式和边界见 [CLI 执行器](docs/cli-harnesses.md)。
4. 检查运行事件及交付文件；可以补充说明、回答运行中的权限问题、取消或返工。失败的工单需要显式重试。返工从上一份冻结交付继续。
5. 主 Agent 审阅冻结文件及验证证据，验收或要求返工；集成、冲突处理和目标项目上的验证由主 Agent 完成。
6. 主 Agent 应用交付后调用 `mark_applied`，或在 `accept` 中同时标记。Git 项目须提供已在目标分支上的提交；普通目录直接确认。没有文件改动的交付只需验收。有文件改动的前置工单须验收且标记已应用，依赖工单才会开始。

运行中断会保留记录，不会自动重跑。同一数据目录只允许一个服务实例。启动前会用实际 dsh 文件与受限命令后端检查新建的隔离工作目录；环境失败会阻止该项目继续派发，可在调度页修正环境后重新检查。检查不请求模型，也不自动扩大系统权限。

调度页可设置全局、Profile 和供应商并发上限，查看占用及工单等待原因，并暂停新派发而让已有 Run 继续。同一 Profile 可同时执行多张独立工单；默认全局容量为 4。前置交付有文件改动时，依赖工单仍等待它完成应用。工单可声明精确文件或以 `/` 结尾的目录范围；首次执行前可修改依赖和范围。

确认进程范围退出的失败或取消 Run 可保存未完成检查点，显式选择后在新 Run 中接续；检查点不能直接验收。退出未获确认则保持「待恢复」，重启本身不构成退出证明。当前 dsh 公共接口不能重新查询旧进程范围，历史未确认记录不能自动解锁。旧数据库若仍有 `applying` 或 `recovery_required` 应用记录，升级会拒绝启动并保留旧模式，须先用 `f0ae29a` 或更早版本处理。服务关闭会等待已接受的操作和 worker 退出，再释放数据目录。

评价由主 Agent 给出 1–5 分，人可覆盖，绑定具体 Run、交付及 Profile 修订版。返工从此前冻结交付继续，并清除已有应用标记。规则见 [定位 ADR](docs/adr-0002-reviewable-agent-bridge.md) 与 [评价 ADR](docs/adr-0001-evaluation-attribution.md)。

## HTTP 客户端

外部 Agent 使用本机 `http://127.0.0.1:47831/api/v1`。浏览器设置页可创建绑定项目和操作权限的客户端令牌。令牌只显示一次，可随时撤销。请求带 `Authorization: Bearer TOKEN`。`TOKEN` 是占位符，换成设置页显示的那一次密钥。令牌只能访问创建时选中的项目，也只能执行选中的权限。

REST 创建工单、评价必须带 `Idempotency-Key`；留言也支持该请求头。Agent 工具 `dispatch`、`send`、`evaluate` 必须带稳定的 `requestId`，响应丢失时以相同 ID 和输入重试；CLI 可生成 ID，并在发送前输出到 stderr。要求预期版本的请求需传入当前值（`expectedIssueVersion` 或 `expectedVersion`）；版本已变化时请求失败。持久事件用 `GET /api/v1/events?projectId=PROJECT_ID&after=CURSOR` 按序号读取，同一序列也有 `GET /api/v1/events/stream`。断开事件流不会取消 Run。创建项目、修改 Profile、调整全局调度容量仍只由本机浏览器操作者完成。

本机 Agent 还可使用数据目录中的 `agent-token`，CLI 默认自动读取；MCP 提供 `/mcp` HTTP 入口和 `pnpm allmind mcp` stdio 转发。查看工单摘要需要 `issue.read`，读取交付文件额外需要 `delivery.read`。完整用法见 [Agent skill](skills/allmind/SKILL.md)。

```powershell
curl.exe -sS "http://127.0.0.1:47831/api/v1/issues?projectId=PROJECT_ID" -H "Authorization: Bearer TOKEN"
```

上面的示例需要 `issue.read`，并且 `PROJECT_ID` 必须属于该令牌。完整路径见 [API 合约](docs/api-contract.md)。

## 验证与数据

`pnpm check` 检查类型，`pnpm test` 运行确定性测试，`pnpm build` 构建服务与网页。测试覆盖 SQLite 状态与升级、ACP 生命周期与超时、Windows Job 崩溃回收、Git 和普通目录交付、浏览器访问、项目范围的 Bearer HTTP/MCP 权限，以及验收和应用标记。自动化测试与真实模型调用是不同的验证层。

默认数据在 `.allmind/`，其中保存数据库、令牌记录、每次 Run 的私有状态、快照和交付 blob；升级后的旧目录可能还留有历史应用材料。请备份整个目录并限制访问。服务自身的 dsh profile 使用临时目录，避免第二次启动在取得数据目录独占权前改动运行中的 profile。项目目标的写入由主 Agent 负责。原始施工包在 `Lachesis_施工包_2026-09-23/` 目录（早期命名），作为需求依据。
