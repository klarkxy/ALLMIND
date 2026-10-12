# ADR 0002：Lachesis 定位为可审查的 agent-bridge

状态：采用，2026-10-12。取代 `why-lachesis.md` 与 `2026-10-01-decision-lachesis-minimal-system.md` 中的定位（二者移入 `archive/`）；修订施工包 D02「第一阶段只支持 dsh」、D03「沿用 dsh 插件式架构」，以及 ADR 0001 中「由操作者评价」。

## 背景

施工包的最小闭环是：外部主 Agent 提交工单 → 选择 Profile → 启动实例执行 → 交付 → 主 Agent 验收并评价 → 聚合到 Profile。这与 agent-bridge 的协调者 / worker 模型一致，区别在于持久化、可视化、可供人审查、跨会话统一。

10-01 与 10-02 的文档把产品改写为「企业级自托管工单系统」，实现随之偏向以人为主调用方：MCP 入口被删除，评价改由操作者给出，集成、验证与应用由 Lachesis 承担。本 ADR 将方向拉回施工包。

## 决定

### 1. 定位

Lachesis 是持久化、可视化、可供人审查的 agent-bridge。主 Agent 是第一调用方，负责编排、验收、集成与评价；人通过网页观察全过程，可随时代答或改分，但不是必经环节。

### 2. 三个入口，一个服务

- HTTP API、MCP、CLI 同时提供。只有服务进程访问数据目录（沿用单实例租约）；MCP 与 CLI 都是无状态的 HTTP 客户端，不直接打开 SQLite，因此多个宿主并发接入不会争锁。服务未运行时明确报错，不自动拉起第二个实例。
- MCP：服务内挂 Streamable HTTP 端点 `/mcp`，另提供转发到该端点的 stdio 薄层，供只支持 stdio 的宿主使用。
- CLI：`lachesis <operation>`，支持 `--json`；名称与参数和 MCP 工具一致。
- 操作在 `packages/contracts` 中只定义一次（名称、zod schema、描述），MCP 工具与 CLI 子命令由此生成，HTTP 与二者调用同一服务层。
- 面向 Agent 的操作约十个，对齐 agent-bridge：`list_profiles`、`dispatch`、`wait`、`check`、`get_result`、`get_transcript`、`answer`、`send`、`cancel`、`evaluate`。
- `wait` 有上限：超时返回「仍在运行」而非失败；Run 结束或需要输入时立即返回，并附带待处理的审批与提问。`dispatch` 必须带幂等键。
- 提供一份面向主 Agent 的 skill 文档，同时说明 MCP 与 CLI 用法。

### 3. 执行层

CLI 执行器由 Lachesis 自行维护，不依赖 Agent-Bridge 服务或代码；Agent-Bridge 上游仅作为各 CLI 行为细节的参考。后续 worker = CLI + Profile 配置：同一 CLI 可经不同 Profile（home、配置、技能、MCP）成为不同 worker。

### 4. 权限

不自建操作系统级沙箱。worker 是封闭盒子：输入为工单、工作区快照与参考资料，输出为冻结交付；缺少信息时在交付或提问中说明，由主 Agent 补充或返工。worker 不需要联网，也不需要写工作区外的权限。

- CLI 保持询问模式，不开 yolo / 自动批准；Lachesis 按规则即时回答 ACP 权限请求：

  | ACP `kind` | 规则 |
  |---|---|
  | `edit` / `delete` / `move` | `locations` 经 realpath 后位于工作区内则放行，否则拒绝 |
  | `read` / `search` | 工作区内或已声明的参考路径内放行，否则拒绝 |
  | `fetch` | 拒绝 |
  | `execute` | 放行，命中出界规则则拒绝（见下） |
  | 其他 / 无法判定 | 上报主 Agent |

- 规则无法判定的审批与 CLI 的用户提问上报主 Agent（经 `wait` 返回，网页中人也可代答）。默认超时：审批 10 分钟未答则拒绝该次请求；提问 30 分钟未答则取消该提问，worker 自行判断继续。两者都不终止 Run。
- shell 无法静态判定影响范围，因此去除其「武装」而不是拦截：环境中移除令牌类变量（如 `GITHUB_TOKEN`、`GH_TOKEN`、`NPM_TOKEN`）、清空 git 凭据助手、设置 `GIT_TERMINAL_PROMPT=0`，工作区内如有 Git 元数据则移除 remote。另加一层尽力而为的出界规则（如 `git push`、`curl`、`Invoke-WebRequest`、工作区外绝对路径），它不是安全边界。
- CLI 自带沙箱的（DSH 工具沙箱、Codex `workspace-write`）启用之。无交互权限通道的执行器（Codex print、Antigravity）依赖其自身模式。会绕过 ACP 的内置联网工具在 Profile 的 CLI 配置中关闭。
- 每个 Run 如实记录约束来源：`cli-native` 或 `none`。威胁模型是「worker 会犯错」，不是「worker 有恶意」；工作区外的意外写入不进入交付，但可能影响本机文件，这一残余风险被接受。

### 5. 参考资料

两种方式并存，由主 Agent 选择：

- `references`：工单声明的只读绝对路径，realpath 后校验；拒绝文件系统根、用户 home 本身、Lachesis 数据目录与其他 Run 的目录。
- 附件：复制进工作区的保留目录，冻结交付时排除。

### 6. 交付、验收与集成

Lachesis 只产出冻结交付：Git 项目为相对 base revision 的 patch 与文件集，普通目录为文件集与原文件哈希。验收、集成与应用归主 Agent。移除集成候选（三方合并）、验证命令、显式应用、备份回滚与应用恢复；Lachesis 从不写入目标项目。交付文件审阅界面保留。

### 7. 评价

评价由主 Agent 给出，人可覆盖。ADR 0001 的归因规则（评价对象为工单、绑定 Run / 交付 / Profile 修订、每工单一个有效样本）不变，只是评价者可以是 Agent 或操作者。

### 8. 收缩

- 删除 DSH「外层受限令牌包住整个进程范围」的路径及相关预检；保留 DSH 自带的工具沙箱。
- 保留 Windows Job 进程范围管理与退出确认：它是生命周期与回收机制，不是安全边界。

## 保持的不变量

- worker 不自验收、不自评分。
- 每个 Run 独立工作区；Lachesis 不写目标项目。
- 只有托管进程范围确认退出才算退出；未确认保持 `recovery_required`，重启不解锁。
- 凭据不写入 Profile、工单、日志或交付。
- 变更类请求幂等。

## 待定

- 去掉 Lachesis 的应用步骤后，依赖工单如何判定前置已落地（例如由主 Agent 显式标记已应用及目标版本）。
- cordis 插件架构是否保留。
- 哪些 CLI 的内置联网工具不经 ACP 权限请求（逐家核实）。
- 隔离工作区是否携带 Git 元数据，以及 remote 的处理方式。

## 实施顺序

1. P0：验证并提交现有多 CLI 执行器改动，作为基线。
2. P1：操作表 + 恢复 MCP（`/mcp` 与 stdio 薄层）+ CLI + skill 文档。
3. P2：权限规则引擎、上报与超时、shell 去凭据。
4. P3：参考路径与附件。
5. P4：移除集成 / 验证 / 应用链路与 DSH 外层受限令牌路径；评价改由主 Agent 给出。
6. P5（后续）：Profile 扩展为完整 worker 配置。
