# CLI 执行器

参照 [Agent Bridge 上游](https://github.com/Fei2411/Agent-Bridge/tree/5560e065f5aa7d7d5155cd17a28baa231208b7ed)，目录包含 11 个内置执行器。ALLMIND 直接使用 CLI 的 ACP 或流式协议，不依赖 Agent Bridge 服务或 MCP 管理接口。

| 执行器 | 协议 | 默认启动命令 |
| --- | --- | --- |
| DeepSeek Harness | ACP | 项目固定的 dsh 0.1.7-alpha.2，`--profile acp` |
| Grok Build | ACP | `grok --no-auto-update agent --no-leader stdio` |
| Kimi Code | ACP | `kimi acp` |
| Cursor | ACP | `cursor-agent acp`，备用 `agent acp` |
| Claude Code | ACP | `claude-agent-acp`，备用 `claude-code-acp` |
| OpenCode | ACP | `opencode acp` |
| Devin CLI | ACP | `devin acp` |
| ZCode | ACP | `zcode-acp-server`，备用 `zcode-acp server` |
| MiniMax Code | ACP | `mcode acp` |
| Antigravity | Stream JSON | `agy` |
| Codex CLI | JSONL | Codex Desktop CLI 优先，备用 PATH `codex` |

创建、编辑、复制 Profile 时可选择执行器。其他 CLI 的模型使用它自身的标识（OpenCode 的 `provider/model`、ZCode 的 `provider\model` 等）；留空使用 CLI 默认。思考强度留空使用默认，检查能力时不发送模型 prompt。显式指定的模型或强度不支持时会失败。Devin 的模型标识包含强度，不另外填写思考强度。

## 执行器发现与探测

`list_executors`（对应 `GET /api/v1/executors`）报告每个执行器的程序解析与启动检查：程序来源为 `configured`（Profile/命令行配置）、`default`（内置命令经 PATH 与已知安装目录）、`fallback`（备用命令）或 `pinned`（DSH 捆绑、Codex 桌面安装）；启动检查只执行版本标志，每个 harness 的 `versionArgs` 可调——Grok 固定为 `['--no-auto-update', '--version']`，其余默认 `['--version']`。从不安装、不切换账户、不改全局配置。

`probe_executor` 在独立临时目录分级探测，每一步的状态独立记录：

| 阶段 | 做什么 | 证明什么 |
| --- | --- | --- |
| `program` | 解析命令到磁盘上的文件 | 安装存在、路径可用 |
| `launch` | 以 version 标志启动，收集 ≤64 KB 输出 | 程序可执行（版本可能仍未知） |
| `session` | ACP initialize + `session/new`，不发 prompt | 协议握手与凭据层可用；打印 CLI（Antigravity/Codex）记 `not_applicable` |
| `login` | 依据各阶段错误判定 | `verified` 只在一次 `live` 请求通过后；认证类错误报 `required`，否则 `unverified` |
| `modelSelection` | 请求的 modelId 对目录做 exact/unique/ambiguous/none 匹配 | 模型标识可解析；歧义返回候选而不猜测 |
| `reasoning` | 请求的 effort 是否在选中模型报告的选项内 | 强度被支持；不支持的值失败且不回退 |
| `liveRequest` | `live: true` 时发送恰好一次真实模型请求 | 端到端可用；其余阶段永不发 prompt |

`check_profile` 对某个 Profile 跑同一套探测并汇总为 `status`（`ready`、`disabled`、`executor_missing`、`not_launchable`、`login_required`、`session_failed`、`model_unavailable`、`model_ambiguous`、`effort_unsupported`、`live_failed`）与 `verifiedLevel`（`none → program → launch → session → model_selection → live_request`）；结果缓存在内存 `lastCheck`（`get_profile`/`list_profiles` 可见），不持久化。

## 模型标识

探测会话返回的模型目录统一为 profile 可用的 `modelId`：MiniMax 的 `m:<prov>:<model>:u` 解码为 `provider/model`，`:v:<variant>` 为 `provider/model#variant`；ZCode 的 `provider\model` 规范为 `provider/model`（两种拼写在匹配中等价）；其余客户端原样使用其 wire 值（OpenCode 即 `provider/model`）。匹配的 `exact`/`unique` 采用；`ambiguous` 列出候选让调用方选择；`none` 附建议后失败。用户指定的模型从不被静默替换。

## 验证级别

四类证据各自独立，低级别不蕴含高级别：

1. **源码与 mock 测试**：`pnpm test` 中的受控执行器与夹具 ACP agent。
2. **本机程序与协议**：`list_executors` + `probe_executor`（不发模型请求）证明程序存在且协议可用。
3. **真实模型请求**：`probe_executor --live`/`check_profile --live` 或一次真实 Run 的交付。
4. **完整无人值守工作流**：工单经审批、冻结交付、验收应用的端到端通过（`scripts/agent-acceptance.mjs`）。

构建成功、`--version` 能跑、ACP 会话能建都不证明模型可用；真实请求与完整工作流需分别记录证据。

先自行安装并登录所需 CLI。Claude Code 需要 ACP 适配包，产品的 `claude` 命令不是 ACP 服务；ZCode 同样需要 ACP 服务命令。Profile 不保存密钥；CLI 复用本机登录和供应商配置，临时目录与工作区由本次 Run 管理。可指定已安装程序的路径，不使用 shell 命令串，不自动安装或切换账户。

DSH 固定以原生工具边界（native-tools）运行：其自身 workspace-write 工具沙箱加 Windows 原生 Job，外层整进程受限身份边界已移除。其他 CLI 使用受信主机边界（trusted-host）：ALLMIND 管理执行进程及退出证据，文件权限仍由 CLI 自身控制。所有执行器都支持只读工单——只读是权限规则护栏（拒绝 `edit`/`delete`/`move`，含文件变更的交付无法发布），不是进程级沙箱；`full` 隔离要求已移除，新工单只能请求 trusted-host。Antigravity 和 Codex print 模式无法转交交互式权限询问，保持其自身单次放行模式。其余执行器的权限请求由 ALLMIND 按固定规则当场回答（见 runtime-contract.md 的权限判定表），只有无法判定的才上报；有界无人值守工单直接拒绝无法判定的请求。Codex 使用上游的自动审批审查模式，不开启 yolo。

工单领取时冻结执行器、命令、模型、强度和权限选择。后续消息继续同一会话；取消和关闭必须确认进程范围退出。CLI 缺失、登录失败、模型不支持、输出异常或非正常完成都不能生成可验收交付。单个 CLI 不可用不阻止同一项目的其他正常执行器。交付、验收和 applied 标记的流程与 DSH 相同。

所有接入都有可控进程测试；本机安装、模型调用与持续运行的实测结果需要分别记录，构建成功本身不代表每个供应商已登录或可用。
