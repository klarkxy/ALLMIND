# CLI 执行器

参照 [Agent Bridge 上游](https://github.com/Fei2411/Agent-Bridge/tree/5560e065f5aa7d7d5155cd17a28baa231208b7ed)，目录包含 11 个内置执行器。Lachesis 直接使用 CLI 的 ACP 或流式协议，不依赖 Agent Bridge 服务或 MCP 管理接口。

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

先自行安装并登录所需 CLI。Claude Code 需要 ACP 适配包，产品的 `claude` 命令不是 ACP 服务；ZCode 同样需要 ACP 服务命令。Profile 不保存密钥；CLI 复用本机登录和供应商配置，临时目录与工作区由本次 Run 管理。可指定已安装程序的路径，不使用 shell 命令串，不自动安装或切换账户。

DSH 固定以原生工具边界（native-tools）运行：其自身 workspace-write 工具沙箱加 Windows 原生 Job，外层整进程受限身份边界已移除。其他 CLI 使用受信主机边界（trusted-host）：Lachesis 管理执行进程及退出证据，文件权限仍由 CLI 自身控制。所有执行器都支持只读工单——只读是权限规则护栏（拒绝 `edit`/`delete`/`move`，含文件变更的交付无法发布），不是进程级沙箱；`full` 隔离要求已移除，新工单只能请求 trusted-host。Antigravity 和 Codex print 模式无法转交交互式权限询问，保持其自身单次放行模式。其余执行器的权限请求由 Lachesis 按固定规则当场回答（见 runtime-contract.md 的权限判定表），只有无法判定的才上报；有界无人值守工单直接拒绝无法判定的请求。Codex 使用上游的自动审批审查模式，不开启 yolo。

工单领取时冻结执行器、命令、模型、强度和权限选择。后续消息继续同一会话；取消和关闭必须确认进程范围退出。CLI 缺失、登录失败、模型不支持、输出异常或非正常完成都不能生成可验收交付。单个 CLI 不可用不阻止同一项目的其他正常执行器。交付、验收和 applied 标记的流程与 DSH 相同。

所有接入都有可控进程测试；本机安装、模型调用与持续运行的实测结果需要分别记录，构建成功本身不代表每个供应商已登录或可用。
