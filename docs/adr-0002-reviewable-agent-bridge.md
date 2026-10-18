# ADR 0002：ALLMIND 定位为可审查的 agent-bridge

状态：采用，2026-10-12。取代「企业级自托管工单系统」定位（原文已移除，见 git 历史中的 `why-lachesis.md` 与 `2026-10-01-decision-lachesis-minimal-system.md`）；修订施工包 D02「第一阶段只支持 dsh」、D03「沿用 dsh 插件式架构」，以及 ADR 0001 中「由操作者评价」。

## 背景

施工包的最小闭环是：外部主 Agent 提交工单 → 选择 Profile → 启动实例执行 → 交付 → 主 Agent 验收并评价 → 聚合到 Profile。这与 agent-bridge 的协调者 / worker 模型一致，区别在于持久化、可视化、可供人审查、跨会话统一。

10-01 与 10-02 的文档把产品改写为「企业级自托管工单系统」，实现随之偏向以人为主调用方：MCP 入口被删除，评价改由操作者给出，集成、验证与应用由 ALLMIND 承担。本 ADR 将方向拉回施工包。

## 决定

### 1. 定位

ALLMIND 是持久化、可视化、可供人审查的 agent-bridge。主 Agent 是第一调用方，负责编排、验收、集成与评价；人通过网页观察全过程，可随时代答或改分，但不是必经环节。

### 2. 三个入口，一个服务

- HTTP API、MCP、CLI 同时提供。只有服务进程访问数据目录（沿用单实例租约）；MCP 与 CLI 都是无状态的 HTTP 客户端，不直接打开 SQLite，因此多个宿主并发接入不会争锁。服务未运行时明确报错，不自动拉起第二个实例。
- MCP：服务内挂 Streamable HTTP 端点 `/mcp`，另提供转发到该端点的 stdio 薄层，供只支持 stdio 的宿主使用。
- CLI：`allmind <operation>`，支持 `--json`；名称与参数和 MCP 工具一致。
- 操作在 `packages/contracts` 中只定义一次（名称、zod schema、描述），MCP 工具与 CLI 子命令由此生成，HTTP 与二者调用同一服务层。
- 面向 Agent 的操作约十个，对齐 agent-bridge：`list_profiles`、`dispatch`、`wait`、`check`、`get_result`、`get_transcript`、`answer`、`send`、`cancel`、`evaluate`。（由 ADR 0003 修订：扩展为完整管理工具表，含项目/Profile 管理、执行器探测、调度器、`status` 与 `get_delivery_file`）
- `wait` 有上限：超时返回「仍在运行」而非失败；Run 结束或需要输入时立即返回，并附带待处理的审批与提问。`dispatch` 必须带幂等键。
- 提供一份面向主 Agent 的 skill 文档，同时说明 MCP 与 CLI 用法。

### 3. 执行层

CLI 执行器由 ALLMIND 自行维护，不依赖 Agent-Bridge 服务或代码；Agent-Bridge 上游仅作为各 CLI 行为细节的参考。后续 worker = CLI + Profile 配置：同一 CLI 可经不同 Profile（home、配置、技能、MCP）成为不同 worker。

### 4. 权限

不自建操作系统级沙箱。worker 是封闭盒子：输入为工单、工作区快照与参考资料，输出为冻结交付；缺少信息时在交付或提问中说明，由主 Agent 补充或返工。worker 不需要联网，也不需要写工作区外的权限。

- CLI 保持询问模式，不开 yolo / 自动批准；ALLMIND 按规则即时回答 ACP 权限请求：

  | ACP `kind` | 规则 |
  |---|---|
  | `edit` / `delete` / `move` | `locations` 经 realpath 后位于工作区或本 Run 临时目录内则放行，否则拒绝；无 `locations` 视为无法判定（由 ADR 0003 修订：路径证据还包括结构化 `rawInput`，并新增 `ownedPaths`/`readOnlyPaths` 作用域判定） |
  | `read` / `search` | 工作区、临时目录或已声明的参考路径内放行，否则拒绝；无 `locations` 放行（默认作用于工作目录） |
  | `fetch` | 拒绝 |
  | `think` / `switch_mode` | 放行 |
  | `execute` | 放行，命中出界规则则拒绝（见下） |
  | `other` / 无 `kind` / 无法判定 | 人工值守上报主 Agent；有界无人值守直接拒绝 |

- 许多 CLI 先发 `tool_call` 通知、再发只带 `toolCallId` 的权限请求，运行时按 `toolCallId` 合并此前的 `kind`、`locations`、`rawInput` 再判定。放行只选 `allow_once`，从不选 `allow_always`。每次判定记为 `run.permission_decision` 事件，供人审查。
- 规则无法判定的审批上报主 Agent（经 `wait` 返回，网页中人也可代答），10 分钟（`ALLMIND_PERMISSION_TIMEOUT_MS`）未答则以 `allmind-timeout` 身份拒绝该次请求，Run 继续。ACP 目前没有独立的「向用户提问」通道，worker 的疑问通过最终回复或交付说明返回，由主 Agent 补充说明或返工；原定的「提问 30 分钟取消」不实现。
- shell 无法静态判定影响范围，因此去除其「武装」而不是拦截：worker 环境中移除发布、代码托管与云平台凭据（如 `GITHUB_TOKEN`、`GH_TOKEN`、`NPM_TOKEN`、`AWS_*`），保留模型凭据；清空 git 凭据助手，设置 `GIT_TERMINAL_PROMPT=0`。Git 项目的工作区由提交对象物化而成，不含 `.git`，无 remote 可用。另加一层尽力而为的出界规则：命令含 `git push`、`curl`、`Invoke-WebRequest`、`gh`、`ssh` 等，或含目标项目、ALLMIND 数据目录的绝对路径时拒绝。规则不拦「任意工作区外路径」，否则 `C:\Program Files` 之类的工具路径会持续误拒。它不是安全边界。
- CLI 自带沙箱的（DSH 工具沙箱、Codex `workspace-write`）启用之。无交互权限通道的执行器（Codex print、Antigravity）依赖其自身模式。会绕过 ACP 的内置联网工具在 Profile 的 CLI 配置中关闭。
- 每个 Run 如实记录约束来源：`cli-native` 或 `none`。威胁模型是「worker 会犯错」，不是「worker 有恶意」；工作区外的意外写入不进入交付，但可能影响本机文件，这一残余风险被接受。

### 5. 参考资料

两种方式并存，由主 Agent 选择：

- `references`：工单声明的只读绝对路径，realpath 后校验；拒绝文件系统根、用户 home 本身、ALLMIND 数据目录与其他 Run 的目录。
- 附件：复制进工作区的保留目录，冻结交付时排除。

### 6. 交付、验收与集成

ALLMIND 只产出冻结交付：Git 项目为相对 base revision 的 patch 与文件集，普通目录为文件集与原文件哈希。验收、集成与应用归主 Agent。移除集成候选（三方合并）、验证命令、显式应用、备份回滚与应用恢复；ALLMIND 从不写入目标项目。交付文件审阅界面保留。

主 Agent 应用后在 `accept`（或之后单独的 `mark_applied`）中标记「已应用」：Git 项目须提供已在目标分支上的提交（ALLMIND 用 `merge-base --is-ancestor` 校验），因为 Git 工作区由提交物化，未提交的改动不会进入后续工作区；普通目录只需确认。依赖工单在前置工单已验收且「已应用」（或其交付没有文件改动）后才开始。返工已验收的工单会清除「已应用」并重新阻塞依赖。旧数据库中若存在 `applying` 或 `recovery_required` 的应用记录，服务拒绝启动，须先用 f0ae29a 及更早版本处理。

### 7. 评价

评价由主 Agent 给出，人可覆盖。ADR 0001 的归因规则（评价对象为工单、绑定 Run / 交付 / Profile 修订、每工单一个有效样本）不变，只是评价者可以是 Agent 或操作者。

### 8. 收缩

- 删除 DSH「外层受限令牌包住整个进程范围」（whole-range）的路径及相关预检；DSH 一律使用 native-tools（自带的 workspace-write 工具沙箱）。历史 Run 记录中的 `whole-range` 仍可读取显示。
- 删除工单的 `isolationRequirement: full`：已无执行器能提供。仍以 `full` 存储的未结工单不再派发，提示取消或重建。
- `accessMode: read-only` 保留为规则护栏，适用所有执行器：权限规则拒绝写类工具请求；只读 Run 的交付若含文件改动则不能发布，Run 失败。shell 写入不被拦截，但进不了交付。
- Profile 配置不再有 `boundaryMode`，迁移时从现有 Profile 移除，修订历史保留原值。
- 保留 Windows Job 进程范围管理与退出确认：它是生命周期与回收机制，不是安全边界。

## 保持的不变量

- worker 不自验收、不自评分。
- 每个 Run 独立工作区；ALLMIND 不写目标项目。
- 只有托管进程范围确认退出才算退出；未确认保持 `recovery_required`，重启不解锁。
- 凭据不写入 Profile、工单、日志或交付。
- 变更类请求幂等。

## 待定

- cordis 插件架构是否保留。
- 哪些 CLI 的内置联网工具不经 ACP 权限请求（逐家核实）。

## 实施顺序

1. P0：验证并提交现有多 CLI 执行器改动，作为基线。
2. P1：操作表 + 恢复 MCP（`/mcp` 与 stdio 薄层）+ CLI + skill 文档。
3. P2：权限规则引擎、上报与超时、shell 去凭据。
4. P3：参考路径与附件。
5. P4：移除集成 / 验证 / 应用链路与 DSH 外层受限令牌路径；评价改由主 Agent 给出。
6. P5（后续）：Profile 扩展为完整 worker 配置。
