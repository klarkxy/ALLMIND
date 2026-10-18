# ALLMIND 运行时契约

状态：2026-09-24 实机记录。施工包 M0 的运行时选择和复现依据在此冻结；模型可用性以每次运行时的 OCG 路由状态为准。

P4b 修订（ADR 0002）：外层 restricted-token 的 whole-range 边界已移除——它在实机上必然命中下方记录的 `SetNamedSecurityInfoW (Win32 5)`。DSH 固定以 native-tools 边界运行（自身的 workspace-write 工具沙箱加 Windows 原生 Job），自定义命令等 CLI 执行器固定 trusted-host 边界，不再接受 `full` 隔离要求；历史快照中的 `whole-range` 仅供展示。`read-only` 不再是进程级沙箱，而是权限规则护栏：只读工单的 `edit`/`delete`/`move` 一律拒绝（`read-only ticket`），其余判定不变；shell 写入不被拦截，但含文件变更的只读交付无法发布，Run 判失败。

## 固定版本与组合

- `@deepseek-ai/dsh`、`@deepseek-ai/dsh-subprocess`、`@deepseek-ai/dsh-subprocess-local` 与相关 dsh 包固定为 `0.1.7-alpha.2`，见 `pnpm-lock.yaml`。
- `@agentclientprotocol/sdk` 为 `1.4.0`；ALLMIND 使用 dsh 的 `acp` profile，通过 stdio JSON-RPC 连接。Web 服务使用单独的 `allmind` profile 和 `@deepseek-ai/dsh-host-webserver`。
- ACP profile 的 base 组合包含 `llm-pi-ai`、凭据、会话和工具插件。定制供应商写在服务数据目录 `dsh/cordis.patch.yml`；每次 Run 把这份补丁复制到独立 `run-homes/<runId>`，不复用 dsh 会话目录。
- Profile 行为快照是 `providerRef`、`modelId`、可选 `reasoningEffort`。运行前通过 ACP `session/set_config_option` 明确选择 `model`（值为 JSON 数组 `[provider, model]`）和 `reasoning_effort`，并核对返回的当前值；配置不被支持时不能静默换路由。
- Profile 表单的「检查可用强度」在独立临时目录建立无 prompt ACP 会话，读取该模型当前给出的 `reasoning_effort` 选项，确认进程范围退出后清理；没有选项时使用供应商默认。实际 Run 在发出 prompt 前仍重复核对行为配置。

## Run 生命周期

每张被领取的工单建立独立工作区、`DSH_HOME`、ACP 进程范围和会话。事件从 ACP 通知写入持久事件表，客户端断线后仍能按游标补读。一次 prompt 结束只表示执行结束；ALLMIND 在确认进程范围已退出后冻结交付，交付由操作者验收；ALLMIND 不集成也不应用，主 Agent 自行应用后以 applied 标记回报。取消通过 ACP `session/cancel` 和进程范围关闭处理，不使用全局 dsh 会话取消。Windows 启动前探测原生 Job 支持，并使用固定版本的文件和受限 Shell 后端实际验证隔离工作目录。缺少能力时阻止派发，检查不请求模型。

2026-09-25 修订：进程范围退出无法确认时，工单持久保持「待恢复」，跨服务重启也不解除。当前公共 SubprocessHandle 没有可持久化的范围身份，Windows Job 无名称，旧原生句柄无法重开；kill-on-close 的预期行为不能替代某次 Run 的实际退出证明。仅有确切退出事件的未完成 Run 才能冻结检查点并显式接续。实现没有根据 PID 消失或操作者勾选来伪造退出确认。

预检通过时生成绑定工作目录、dsh Home、配置元数据、运行时版本和当前进程身份的短期一次性凭据，正式启动消费它；配置变化或跨工作区均重新检查。预检只加载固定的沙箱、文件和命令执行后端，不加载模型或凭据插件；自定义 profile 对工具实现的覆盖不在这个检查的证明范围内。检查只探测服务私有工作目录上的原生后端能力，不再做任何 ACL 授权。

本次在受限 Windows 身份下使用真实后端、无模型的检查稳定返回 `sandbox_write_grant_failed`，命中 `SetNamedSecurityInfoW failed (Win32 5)`；兼容环境成功路径有确定性测试，尚未获得普通用户启动环境的原生成功证据。未修改全局 ACL，也未以关闭沙箱方式继续执行。

敏感环境变量由 dsh subprocess 默认从父进程环境中清除。给自定义 OCG 路由提供的 `OCG_GATEWAY_KEY` 必须明确传给 ACP 子进程；不得写入 Profile、工单、日志或文档。dsh 工具子进程仍按其自己的环境清理规则处理凭据。
ACP 文本流可能把同一凭据拆在多个事件里，持久事件因此只保留文本更新的类型等元数据；完整回复在形成交付摘要前整体脱敏。

## 权限判定

worker 的 ACP 权限请求由确定性规则当场回答，只有规则无法判定的才上报。许多 agent 先发 `tool_call` 通知、再发只带 `toolCallId` 的权限请求；运行时按 `toolCallId` 合并此前通知里最新的 `kind`、`locations`、`rawInput` 再交给规则，请求自带字段优先。路径证据按序为：`locations` → 结构化 `rawInput` 键 → 内容中的 ACP `diff` 条目路径（`content.diff`）→ 内容文本拼出的完整 JSON 参数对象（`content.<key>`，如 Kimi Code 的累积参数流）；只接受完整解析的 JSON 对象，未完成片段与 `title` 等自由文本永不作为证据。规则不是安全边界，只是防错的护栏。

| 工具 `kind` | 判定 |
|---|---|
| `fetch` | 拒绝 |
| `think` / `switch_mode` | 放行 |
| `edit` / `delete` / `move` | 路径证据（`locations`、结构化 `rawInput` 键、`content.diff`/`content.<key>` 内容证据，见上）经 realpath（取最近存在的祖先再接回剩余部分）规范化后全部落在工作区或本 Run 临时目录内则放行，任一在外拒绝；无路径证据或 `locations` 与 `rawInput` 证据冲突无法判定；命中工单 `readOnlyPaths` 拒绝；非空 `ownedPaths` 之外无法判定 |
| `read` / `search` | 无路径证据放行（默认作用于工作目录）；全部落在可写或声明的只读根内放行，否则拒绝 |
| `execute` | 命中出界规则则拒绝：命令文本含 `git push`、`curl`、`wget`、`Invoke-WebRequest`、`gh`、`ssh`、`scp`、`docker push`、`npm/pnpm/yarn publish` 等，或含受保护根（工单项目目标、ALLMIND 数据目录）的绝对路径。否则放行；不拦「任意工作区外路径」，避免 `C:\Program Files` 类误拒 |
| `other` / 无 `kind` / 无法判定 | 人工值守上报主 Agent；有界无人值守直接拒绝。`other` 同时给出路径与内容类键时推断为 `edit` 再判定；`title` 等自由文本永不当路径证据，也绝不推断 `execute` |

放行只选 `allow_once`，不选 `allow_always`；拒绝选 `reject_once`，选项缺失时回 `cancelled`。每次判定记为持久 `run.permission_decision` 事件（`toolCallId`、`kind`、`kindSource`、`decision`、`reason`、`paths`、`pathSource`、`locations`、`source`、脱敏 `title`），包括超时决定：规则判定记 `source: 'rule'`，主 Agent/操作者回答记 `'agent'`/`'operator'`，超时记 `'timeout'`。上报生成普通问题并附完整 `PermissionContext`（规范化路径及其 scope 分类、命令、写内容摘要、`ticketScope`、规则原因、选项与过期时间），经工单问题流程由主 Agent 或网页操作者回答；默认 10 分钟（`ALLMIND_PERMISSION_TIMEOUT_MS`）未答则以 `allmind-timeout` 身份按 `reject_once` 拒绝并让 Run 继续。路径规范化与工单作用域规则的完整说明见 ADR 0003 §4。

无交互权限通道的执行器（Antigravity、Codex print）保持自身单次放行模式，其余执行器一律把权限请求交给本规则，与工单 attendance 无关。

worker 环境去除发布、代码托管与云平台凭据（`GITHUB_TOKEN`/`GH_TOKEN`、`GITLAB_TOKEN`、`NPM_TOKEN`/`NODE_AUTH_TOKEN`、`AWS_*`、`AZURE_*`、`GOOGLE_APPLICATION_CREDENTIALS`、`SSH_AUTH_SOCK` 等固定名单），保留模型凭据（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`OCG_GATEWAY_KEY`、`DEEPSEEK_API_KEY` 等，不按 `*_API_KEY` 模式匹配）。同时设 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`，清空 `GIT_ASKPASS`/`SSH_ASKPASS`，并通过 `GIT_CONFIG_*` 追加 `credential.helper=` 置空 git 凭据助手。

## 本机 OCG 配置示例

仅在本机 OCG 已启用相应模型协议时使用。将下面内容放入服务数据目录 `dsh/cordis.patch.yml`；端口按 OCG 当前监听值修改。Key 通过启动 ALLMIND 进程时的 `OCG_GATEWAY_KEY` 环境变量提供，配置文件只保留引用。

```yaml
- id: llm-pi-ai
  config:
    providers:
      local-ocg:
        displayName: Local OCG
        apiKeyEnv: OCG_GATEWAY_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:19042/v1
        models:
          - id: minimax-m3
            contextWindow: 200000
          - id: step-5-preview
            contextWindow: 200000
          - id: step-3.7-flash
            contextWindow: 200000
          - id: mimo-v2.6-flash
            contextWindow: 200000
```

模型容量值必须由当前供应商目录或用户配置确认；示例值只用于本次隔离调试，不能当作产品默认值。

## 复现与结果

本地确定性契约：`pnpm --filter @allmind/runtime test` 覆盖模型选项确认、两个 Run 的目录与会话隔离、ACP 事件、权限答复、局部取消和退出范围。`pnpm check` 与 `pnpm build` 检查接口及产物。`dsh --profile acp --help` 只证明 CLI 可启动，不算模型调用。

2026-09-24，本机 OCG 开发实例监听 `127.0.0.1:19042`。用隔离 `DSH_HOME`、上述 `local-ocg` 路由和不含文件操作的短 prompt 调用：

| 模型 | OCG `/v1/models` 与路由解释 | ACP 实测 |
|---|---|---|
| `minimax-m3` | 在目录中；有三条可用候选 | 成功，`end_turn`，收到文本事件，关闭后 `rangeExited=true` |
| `step-3.7-flash` | 在目录中 | 成功，`end_turn`，收到文本事件，关闭后 `rangeExited=true` |
| `step-5-preview` | 不在目录；候选均为 `mapping_protocol_incompatible` | ACP 会话可建，prompt 报 `Connection error`，无交付 |
| `mimo-v2.6-flash` | 不在目录；候选均为 `mapping_protocol_incompatible` | ACP 会话可建，prompt 报 `Connection error`，无交付 |

`minimax-m3` 与 `step-3.7-flash` 构成两套当前用户可用的真实模型配置。向 `local-ocg/minimax-m3` 显式设置 `high` 思考强度时，dsh 在 prompt 前返回 `unknown reasoning effort`，未静默使用默认值。当前两套配置均未提供可选思考强度，因此实机成功路径使用供应商默认值；支持值的选择和生效由确定性 ACP 测试覆盖。

这份记录仅证明当时的本机路由状态；原先点名的后两者需要在 OCG 侧启用可用协议并重测，不能把 ACP 会话建立当成模型成功。OCG 的协议配置是其独立持久设置。

## 待验证边界

M0 的两套可用配置已有真实短请求；同 Profile 两个 `minimax-m3` ACP 实例的实机并发也已验证：不同会话和目录，取消 A 的流式请求后 B 正常 `end_turn`，两个进程范围均退出且工作目录未交叉写入。M3 已有有界超时、服务独占、确定性并发测试和 Windows 原生 Job 崩溃实测；公共 subprocess API 仍不提供跨重启逐个查询旧 Run 范围的身份，重启中断标记不能当作该证明。每次升级 dsh 版本须重复 ACP 配置、事件、取消、范围退出与交付隔离测试。
