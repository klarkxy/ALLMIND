# ALLMIND

本机运行、可供人审查的 Agent 工单与交付工作台。主 Agent 通过 HTTP、MCP 或 CLI 派发工单，由 DeepSeek Harness、Claude Code、Codex CLI、Cursor、OpenCode、Devin CLI、Grok Build、Kimi Code、ZCode、MiniMax Code 或 Antigravity 在独立工作区中执行并冻结交付物；ALLMIND 自身不直接写入目标项目。

## 核心特性

- **隔离执行与冻结交付**：每次 Run 使用独立工作目录与会话，支持 Git 仓库与普通目录项目，交付物冻结后交由主 Agent 验收并应用。
- **多执行器与并发调度**：统一调度多种 CLI / DSH 执行器，支持全局、Profile 与供应商级并发上限、暂停新派发与依赖工单编排。
- **可恢复与可审计**：运行中断保留记录不自动重跑；支持人工在网页端观察、补充说明或代答权限请求，并记录 1–5 分交付评价。
- **多入口接入**：提供本机 Web 控制台、HTTP API、MCP Server 与 `allmind` CLI，服务默认仅监听回环地址 `127.0.0.1:47831`。

## 快速开始

环境要求：Windows、Node.js `>= 24.16`、`pnpm@10.29.2`（Git 项目需本机可用 `git`）。

```powershell
pnpm install
pnpm build
pnpm start
```

启动后访问 `http://127.0.0.1:47831`。可通过环境变量 `ALLMIND_PORT` 与 `ALLMIND_DATA_DIR` 覆盖监听端口与数据目录。

## 开发与测试

```powershell
pnpm check
pnpm test
pnpm build
node scripts/check-docs.mjs
```

## 文档索引

- [`docs/README.md`](docs/README.md) — 文档总览
- [`docs/runtime-contract.md`](docs/runtime-contract.md) · [`docs/api-contract.md`](docs/api-contract.md) · [`docs/cli-harnesses.md`](docs/cli-harnesses.md)
- [`docs/adr-0001-evaluation-attribution.md`](docs/adr-0001-evaluation-attribution.md) · [`docs/adr-0002-reviewable-agent-bridge.md`](docs/adr-0002-reviewable-agent-bridge.md) · [`docs/adr-0003-main-agent-management.md`](docs/adr-0003-main-agent-management.md)
- [`skills/allmind/SKILL.md`](skills/allmind/SKILL.md) — 面向主 Agent 的接入技能
