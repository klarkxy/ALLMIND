# 第一阶段施工与验收

状态：2026-10-04 完成。原生裸 DSH 的第一阶段已施工、复审，并通过本机真实模型工单和组合项目验收。此前施工过程记录保存在 [历史记录](phase1-acceptance-history-2026-10-04.md)。随后按用户授权分五次提交并推送 origin/main，远端已核对为 f0034264ce30228ec1f107c04eb0e8db7a4e9c26；没有发布版本。本地文档和实机数据按仓库源码发布约定保持忽略。

## 交付范围

主控保留要求、契约、编排、集成与最终验收；Claude 负责前端施工，Grok 负责通用施工和测试。连接中断的前端候选及最后的执行边界界面修订由主控接管，其余候选按独立复审结果整合。施工会话均已结束。

保留现有 Cordis Bundle、SQLite 以及交付→审阅→集成验证→显式应用流程。原生 DSH 固定为仓库包内 0.1.7-alpha.2，不使用 PATH 上的不明版本，不修改全局 DSH 配置。其他执行器、多执行器混跑与跨机执行不属于这一阶段。

工单区分只读/读写、人工/受约束自动执行，不能超过 Profile 上限。领取时冻结完整执行配置，第一次模型请求之前绑定实际材料、基线和私有 harness 配置摘要。历史未记录的完整配置与边界显示未知。

## 用户批准的原生边界

用户单独批准 [私有原生工具方案](private-dsh-native-boundary-proposal-2026-10-04.md)。私有 DSH harness 以本机受信任身份运行，原生文件/终端工具继续使用 SDK 沙箱，原生 Job 保留整个进程范围的管理。Home、配置、AppData 和临时目录均私有。边界按 Run 冻结，绝不自动从整进程隔离切换。

Windows 原生工具隔离能力为 partial；只读和要求 full 的工单仍在领取前拒绝。该模式不提供整个 harness 的操作系统隔离保证。固定版本的 DSH 通过 DSH_PERMISSION_MODE=workspace-write 选择原生工具策略；没有臆造 ACP setMode 能力。

真实预检 [result.json](../.lachesis/native-tool-preflight-1791081742078/result.json) 完整通过：Mimo Pro + 包内 DSH，原生文件/终端工具可写自己的工作区，四次对 peer/control 的文件/终端负向写入均被拒绝；Home/临时路径正确；取消后实际终端后代退出，最终 rangeExited:true。此前连接失败与整进程嵌套 ACL 失败记录全部保留，不算成功。

## 工作区与空间

排队不建立工作目录。只在领取且预约成功后按需物化私有可写副本；文件基线按内容复用，服务 Git 对象和控制文件位于 worker 工作区外，不共享可写 inode 或 Git refs/config。Run 布局为 execution/<id>/{box/{work,state/home,state/output},tmp}，整个父目录计入本 Run 并一起清理。

SQLite 是预约与领域状态的唯一权威。预算包含受管目录实际占用和尚未使用的预约；启动前复查容量，容量不足阻止新工单。软件预算是准入机制，不是操作系统硬配额。

第一阶段不提供共享可写依赖缓存或定时保留策略。成功 Run 在交付持久化、整个进程范围确认退出后即时回收；失败 Run 可在检查点持久化且退出确认后回收，检查点持续保留。API 拒绝尚未实现的缓存额度、成功 Run 保留时间与有限检查点保留天数；界面仅提供已生效的四项预算控制。

## 十张真实工单

无依赖的离线阅读清单，包含增删改、阅读状态、搜索筛选、本地保存、JSON 导入导出、静态启动器和组合检查。十张工单的接口、路径与依赖由 scripts/phase1-live-spec.mjs 固定，使用本机 OCG 的 mimo-v2.6-flash/pro；没有模拟 ACP 或编号串行假依赖。

[执行结果](../.lachesis/phase1-live-1791081924788/result.json)：02:45–03:20 UTC，10 次应用成功，最高 4 个活动/运行 Run，模型请求时间存在真实重叠。每次执行均记录 native-tools 配置快照、实际输入摘要和进程边界事实。Issue 的领域状态为 accepted，对应 Application 的状态为 applied，两者不能混同。

[最终回收核验](../.lachesis/phase1-live-1791081924788/final-storage.json)：十次 Application 均 applied，十个运行父目录全部消失，每个退出事件均有 rangeExited:true，所有交付文件在回收后按记录大小读回成功。活动 Run、预约数和预约字节均为 0；7 个基线清单复用，受管数据根实测约 5.74 MiB（6,021,120 字节，含数据库、交付、日志和检查点），不包含包内 DSH 安装或历史实验目录，不能外推为任意大型项目的占用。

## 组合验收与发现

最终目标目录 [README](../.lachesis/phase1-live-1791081924788/target/README.md) 可启动。主控在最终位置再次检查 8 个模块语法，运行项目真实测试：39 通过、0 失败，见 [组合测试](../.lachesis/phase1-verification/final-project-tests.log)。静态服务另外通过 9 项 HTTP 检查，包括路径越界、Host、方法和 MIME。

真实浏览器 [交互回执](../.lachesis/phase1-verification/browser-workflow.json) 20 项通过：编辑/新增/删除、筛选搜索、刷新保存、文本注入与危险链接拒绝、真实下载、导入确认/取消/非法数据、保存失败保留输入、损坏存储不覆盖和明确恢复、390px 无横向溢出。原始 CLI 回执另存 browser-workflow-receipt.log。已检查 [桌面截图](../.lachesis/phase1-verification/reading-list-desktop.png) 和 [手机截图](../.lachesis/phase1-verification/reading-list-mobile.png)。这些是本次短时本机验收，不代表持续运行压测。

浏览器发现样式覆盖 HTML hidden，使非编辑状态的取消按钮显示。额外修正工单第一次遇连接失败，主控明确选择 Pro 后从已持久化且原目录已回收的检查点恢复；第二次在受限工具环境中检查浏览器超过 12 分钟测试时限，被取消。两次失败、检查点及退出记录均保留，不能计为第十一张成功原生工单。

主控最终仅在示例目标 styles.css 补一条 [hidden] 显示规则，并重新通过以上 39 项测试和 20 项交互。[补正记录](../.lachesis/phase1-live-1791081924788/css-supplement.json) 明确 operatorSupplement:true；没有把失败检查点伪装成 Delivery/Application。两个失败 Run 的父目录已清理，检查点文件仍可读回。浏览器验收应由具有浏览器运行条件的测试环境执行，此次超时作为诊断保留。

## 源码与独立复审

全仓构建和类型检查通过。推送前重新执行完整 pnpm test，191 项全部通过：运行适配器 57、领域 53、工作区 49、调度 4、服务端 22、MCP 6，最终退出码为 0；原始回执在 .lachesis/phase1-verification/pre-push-test.log。推送的 65 个源码文件与已验证工作文件内容一致，源码工作区干净。布局后的工作区路径/临时占用/回收，以及严格类型修订后的领域和服务端 Profile 检查此前亦通过。

架构复审认可单一 SQLite 权威、按需私有副本与诚实的受信任 harness 边界。独立源码复审发现并修正数组冒充边界枚举和 Profile 上限的校验问题后给出 READY；清理前发布/退出校验、敏感路径排除、容量估算、准备失败收尾、重试准入和界面承诺均已修订。

最终独立证据复核给出 READY／PASS：按模型请求时间独立核算峰值为四并行；实物确认十二个运行父目录已删除，十份交付及两份失败检查点仍能读回；样式补正仅追加一条规则、注释与空行；20 项浏览器和 39 项组合测试回执完整。指定七份证据文件核验前后哈希一致。复核未改源、运行模型或读取凭据。

## 全局 DSH 与凭据

新边界阶段的 [元数据对照](../.lachesis/native-tools-stage-global-after.json) 为 unchanged:true：51,546 项，新增/修改/删除均为 0。仅读取元数据，不将凭据内容写入证据。私有真实模型配置仅由本地测试进程通过不透明 bootstrap 注入，不进入施工模型上下文或报告。

更早的整进程实验长窗口曾有 6 项其他 desktop/dsh-plugins 会话与缓存变化、无删除；该历史记录保留，不能宣称所有历史窗口全局目录始终未变。本任务不回滚其他用户活动。
