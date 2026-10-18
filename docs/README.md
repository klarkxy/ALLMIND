# ALLMIND 文档

## 使用

- [../README.md](../README.md)：产品概览、安装与启动。
- [../skills/allmind/SKILL.md](../skills/allmind/SKILL.md)：主 Agent 使用说明（HTTP / MCP / CLI 入口与典型工作流）。
- [api-contract.md](api-contract.md)：HTTP API 与 Agent 工具契约。三个入口（HTTP / MCP / CLI）共用同一套工具表。
- [cli-harnesses.md](cli-harnesses.md)：12 个内置 CLI 执行器目录、执行器探测分级、模型标识与验证级别。
- [runtime-contract.md](runtime-contract.md)：运行时契约——固定版本组合、Run 生命周期、权限判定规则、凭据处理、本机 OCG 配置示例。
- [agent-acceptance.md](agent-acceptance.md)：可重复端到端验收脚本 `scripts/agent-acceptance.mjs` 的用法与证据格式。

## 决策记录（当前有效）

- [adr-0002-reviewable-agent-bridge.md](adr-0002-reviewable-agent-bridge.md)：**当前定位**。ALLMIND 是持久化、可视化、可供人审查的 agent-bridge；主 Agent 负责编排、验收、集成与评价。与其他文档冲突时以此为准。
- [adr-0003-main-agent-management.md](adr-0003-main-agent-management.md)：主 Agent 管理面与审批规范化。管理主体、幂等与版本规则、执行器探测分级、模型匹配、审批上下文、失败分类与紧凑状态。
- [adr-0001-evaluation-attribution.md](adr-0001-evaluation-attribution.md)：评价与 Profile 归因规则（评价者已由 ADR 0002 扩展为主 Agent 或操作者）。

历史设计文档、调研与验收记录已移除，可从 git 历史查阅。
