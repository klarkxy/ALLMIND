# ALLMIND 文档索引

最后更新：2026-10-13

## 定位与决策

- [adr-0002-reviewable-agent-bridge.md](adr-0002-reviewable-agent-bridge.md)：**当前定位**。ALLMIND 是持久化、可视化、可供人审查的 agent-bridge；主 Agent 负责编排、验收、集成与评价。含三入口（HTTP / MCP / CLI）、权限规则、参考资料与实施顺序。与其他文档冲突时以此为准。
- [adr-0003-main-agent-management.md](adr-0003-main-agent-management.md)：主 Agent 管理面与审批规范化。管理主体（本机操作者 + 本机主 Agent）、幂等与版本规则、执行器探测分级、模型匹配、审批上下文、失败分类与紧凑状态。
- [adr-0001-evaluation-attribution.md](adr-0001-evaluation-attribution.md)：评价与 Profile 归因规则（评价者已由 ADR 0002 扩展为主 Agent 或操作者）。

## 契约与设计

- [runtime-contract.md](runtime-contract.md)：运行时契约。
- [api-contract.md](api-contract.md)：HTTP API 与 Agent 工具（HTTP / MCP / CLI）。集成、验证与应用部分将按 ADR 0002 移除。
- [../skills/allmind/SKILL.md](../skills/allmind/SKILL.md)：给主 Agent 的使用说明（skill）。
- [cli-harnesses.md](cli-harnesses.md)：CLI 执行器目录与边界。
- [execution-storage-design-2026-10-04.md](execution-storage-design-2026-10-04.md)：执行目录与存储预算。
- [refactor-phase1-design.md](refactor-phase1-design.md)：Phase 1 插件化重构设计。
- [private-dsh-native-boundary-proposal-2026-10-04.md](private-dsh-native-boundary-proposal-2026-10-04.md)：DSH 原生工具边界。外层受限令牌路径将按 ADR 0002 移除。

## 调研

- [unattended-harness-survey-2026-10-01.md](unattended-harness-survey-2026-10-01.md)：同类产品与无人值守调研。
- [harness-neutral-plan-2026-10-01.md](harness-neutral-plan-2026-10-01.md)：多 harness 施工计划（搁置，技术细节可参考）。

## 验收

- [agent-acceptance.md](agent-acceptance.md)：可重复的端到端验收脚本 `scripts/agent-acceptance.mjs` 的用法与证据格式。

## 验收记录

- [phase1-acceptance-2026-10-04.md](phase1-acceptance-2026-10-04.md)、[phase1-acceptance-history-2026-10-04.md](phase1-acceptance-history-2026-10-04.md)
- [program-repair-acceptance-2026-09-25.md](program-repair-acceptance-2026-09-25.md)、[reading-ledger-real-run-2026-09-24.md](reading-ledger-real-run-2026-09-24.md)、[repair-and-concurrency-plan-2026-09-24.md](repair-and-concurrency-plan-2026-09-24.md)
- [acceptance-2026-09-24.md](acceptance-2026-09-24.md)、[coverage-matrix.md](coverage-matrix.md)（早期，仅供参考）

## 已归档

`archive/` 中的文档已被取代，不要据此实施：

- `why-allmind.md`、`2026-10-01-decision-allmind-minimal-system.md`：「企业级自托管工单系统」定位，被 ADR 0002 取代。
- `orchestration-layer-design.md`、`why-not-existing-frameworks.md`：早期协调层讨论。
