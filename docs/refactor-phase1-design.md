# Lachesis Phase 1 Refactor: DSH Integration & 插件化架构

**目标**: 将 Lachesis 改造成 DSH 风格的 Cordis 插件架构，集成 DSH 的进程管理和沙箱能力

**设计日期**: 2026-10-02  
**状态**: 设计完成，待实施

---

## 1. 核心变更

### 1.1 从 "固定 ACP 执行器" 到 "可插拔 Harness"

**现状**:
- Profile 绑死 ACP 三元组: `providerRef` / `modelId` / `reasoningEffort`
- `RunSupervisor` 硬编码 `new DshAcpRuntime()`
- 只能用 dsh ACP 执行工单

**目标**:
- Profile 存 `harnessId` (如 `"dsh-acp-0.1.7"`) + `configJson`
- 不同 harness 的配置格式由 harness 自己定义
- 支持 dsh / Aider / Cursor / ... 任意 harness

---

### 1.2 从 "运行时权限审批" 到 "前置授权沙箱"

**现状**:
- dsh 内置权限审批（弹窗问用户）
- Lachesis 场景不适用（批量工单无人盯着）

**目标**:
- 工单创建时声明权限边界 (`ownedPaths` / `readOnlyPaths` / ...)
- Lachesis 沙箱在 OS 级强制
- harness 进程违规 = 立即终止，记录到 Run

---

### 1.3 从 "自己管进程" 到 "DSH subprocess + Win32 Job"

**现状**:
- `supervisor.ts` 自己处理 `child_process.spawn` / exit / signal / timeout

**目标**:
- 用 `@deepseek-ai/dsh-subprocess-local` + `dsh-win32-process`
- 统一超时、优雅关闭、崩溃恢复逻辑

---

## 2. 数据模型变更

### 2.1 Profile 表

```typescript
// 旧
interface Profile {
  providerRef: string      // "deepseek-official"
  modelId: string          // "deepseek-v4-flash"
  reasoningEffort: string | null
}

// 新
interface Profile {
  harnessId: string        // "dsh-acp-0.1.7" | "aider-0.62" | ...
  configJson: string       // JSON.stringify(harness 专属配置)
  // 旧字段废弃但保留兼容（迁移脚本填充）
}
```

**dsh harness 的 configJson 示例**:
```json
{
  "providerRef": "deepseek-official",
  "modelId": "deepseek-v4-flash",
  "reasoningEffort": null
}
```

**SQLite 迁移**:
```sql
ALTER TABLE profiles ADD COLUMN harness_id TEXT NOT NULL DEFAULT 'dsh-acp-0.1.7';
ALTER TABLE profiles ADD COLUMN config_json TEXT NOT NULL DEFAULT '{}';

-- 数据迁移：把旧三元组塞进 config_json
UPDATE profiles SET config_json = json_object(
  'providerRef', provider_ref,
  'modelId', model_id,
  'reasoningEffort', reasoning_effort
);
```

---

### 2.2 Issue 权限模型

**当前状态**: `ownedPaths` / `readOnlyPaths` 已存在（v2 迁移），但没真正用

**新增字段** (可选，Phase 2 扩展):
```typescript
interface Issue {
  // ... 已有字段
  
  // Phase 1 先复用现有字段
  ownedPaths?: string[]       // 可写路径
  readOnlyPaths?: string[]    // 只读路径
  
  // Phase 2 扩展
  allowedCommands?: string[]  // 允许的命令
  allowNetwork?: boolean      // 是否允许网络
}
```

**Phase 1 只实现文件系统沙箱**，命令/网络限制留给 Phase 2。

---

## 3. 包结构重组

### 3.1 新包结构

```
packages/
  contracts/              ← 共享类型定义（不变）
  
  plugin-domain/          ← 从 domain 改名，Cordis 插件化
    src/
      plugin.ts           ← 插件入口
      service.ts          ← 原 domain service
      schema.ts           ← 数据库 schema
  
  plugin-workspace/       ← 从 workspace 改名 + 集成 dsh-sandbox
    src/
      plugin.ts
      workspace.ts        ← 原 workspace 逻辑
      sandbox.ts          ← 新增：dsh-sandbox 集成
  
  plugin-runtime-dsh/     ← 从 runtime 改名 + 集成 dsh-subprocess
    src/
      plugin.ts
      executor.ts         ← 原 DshAcpRuntime，改用 dsh-subprocess
  
  plugin-scheduler/       ← 从 server/supervisor.ts 拆出来
    src/
      plugin.ts
      supervisor.ts       ← Run 调度与生命周期管理
  
  plugin-mcp/             ← 从 mcp 改名
  
  base/                   ← 新增：Base Bundle
    cordis.patch.yml      ← 默认配置
    package.json
  
apps/
  server/
    src/
      plugin.ts           ← 简化为 Cordis 启动器
      http.ts             ← HTTP 路由（不变）
      auth.ts             ← 鉴权（不变）
  
  web/                    ← 不变
```

---

### 3.2 Base Bundle 配置示例

```yaml
# packages/base/cordis.patch.yml

- name: "@lachesis/plugin-domain"
  config:
    databasePath: ".lachesis/state.db"
    busyTimeoutMs: 5000

- name: "@lachesis/plugin-workspace"
  config:
    storeRoot: ".lachesis/artifacts"
    enableSandbox: true  # Phase 1 默认开启

- name: "@lachesis/plugin-runtime-dsh"
  config:
    version: "0.1.7-alpha.2"

- name: "@lachesis/plugin-scheduler"
  config:
    tickIntervalMs: 1000
```

---

## 4. 沙箱集成设计

### 4.1 SandboxPolicy 生成

```typescript
// packages/plugin-workspace/src/sandbox.ts
import { SandboxPolicy } from '@deepseek-ai/dsh-sandbox-policy'
import { LocalSandbox } from '@deepseek-ai/dsh-sandbox-local'

export function buildPolicy(issue: Issue, workspacePath: string): SandboxPolicy {
  return new SandboxPolicy({
    // 文件系统
    allowedPaths: [
      workspacePath,  // 整个工作区可写
      ...(issue.ownedPaths || []).map(p => join(workspacePath, p)),
    ],
    readOnlyPaths: (issue.readOnlyPaths || []).map(p => join(workspacePath, p)),
    
    // 禁止访问敏感目录
    deniedPaths: [
      process.env.HOME,
      '/etc',
      'C:\\Windows\\System32',
    ],
    
    // Phase 1: 命令和网络暂不限制
    // allowedCommands: issue.allowedCommands,
    // allowNetwork: issue.allowNetwork ?? false,
  })
}
```

### 4.2 Supervisor 集成

```typescript
// packages/plugin-scheduler/src/supervisor.ts
import { SubprocessHost } from '@deepseek-ai/dsh-subprocess-local'
import { Win32ProcessBackend } from '@deepseek-ai/dsh-win32-process'

export class RunSupervisor {
  private subprocess: SubprocessHost
  
  constructor(
    private readonly domain: DomainService,
    private readonly workspace: WorkspaceService,
    private readonly dataRoot: string,
  ) {
    this.subprocess = new SubprocessHost({
      backend: new Win32ProcessBackend(),
      graceMs: 5000,
      timeoutMs: 120_000,
    })
  }
  
  async startRun(runId: string, issue: Issue, profile: Profile): Promise<void> {
    // 1. 准备工作区
    const workspacePath = await this.workspace.prepare(...)
    
    // 2. 构建沙箱策略
    const policy = buildPolicy(issue, workspacePath)
    const sandbox = new LocalSandbox({ policy })
    
    // 3. 解析 harness 配置
    const config = JSON.parse(profile.configJson)
    
    // 4. 启动 harness 进程（在沙箱里）
    const process = await sandbox.spawn({
      command: ['dsh', '--profile', 'acp'],
      cwd: workspacePath,
      env: {
        DSH_HOME: join(this.dataRoot, 'dsh-homes', runId),
        DSH_DISABLE_APPROVAL: '1',  // 禁用运行时审批
        ...buildEnvFromConfig(config),
      },
    })
    
    // 5. 监听事件
    process.on('exit', (code, signal) => {
      if (sandbox.hadViolation) {
        // 记录沙箱违规
        domain.updateRun(runId, {
          status: 'failed',
          error: {
            code: 'SANDBOX_VIOLATION',
            violations: sandbox.violations,
          },
        })
      }
    })
  }
}
```

---

## 5. 实施计划

### Task 2: 集成 DSH subprocess（implementer）

**目标**: 替换 `supervisor.ts` 的进程管理

**范围**:
- `apps/server/src/supervisor.ts` 的 `startRun` / `observeRun` 方法
- 改用 `dsh-subprocess-local` + `dsh-win32-process`
- 保持现有 API 接口（`RunSupervisor` 的公开方法签名不变）

**验收标准**:
- 现有测试通过（`pnpm test`）
- 手动跑一个真实工单，能正常启动/终止/超时

**依赖**: 无

---

### Task 3: 集成 DSH sandbox（implementer）

**目标**: 在 `workspace` 包集成沙箱

**范围**:
- `packages/workspace/src/` 新增 `sandbox.ts`
- `buildPolicy` 函数（根据 Issue 生成策略）
- `supervisor.ts` 调用沙箱启动进程

**验收标准**:
- 创建工单时声明 `ownedPaths: ['/src']`
- Run 尝试写 `/etc/passwd` → 进程被杀
- Run 日志记录 `SANDBOX_VIOLATION`

**依赖**: Task 2

---

### Task 4: Domain 改造（implementer）

**目标**: Profile 表增加 `harnessId` / `configJson`

**范围**:
- `packages/domain/src/schema.ts` 新增 v3 迁移
- `packages/domain/src/service.ts` 读写新字段
- `packages/contracts/src/index.ts` 更新 `Profile` 类型

**验收标准**:
- 迁移脚本执行成功（旧 Profile 数据迁移到新格式）
- 创建 Profile 时填 `harnessId` / `configJson`
- 旧 API 兼容（读取时从 `configJson` 反解出 `providerRef` 等）

**依赖**: 无

---

### Task 5: 插件化重构（implementer）

**目标**: 把现有包改造成 Cordis 插件

**范围**:
- `packages/domain` → `plugin-domain`
- `packages/runtime` → `plugin-runtime-dsh`
- `packages/workspace` → `plugin-workspace`
- `apps/server/src/supervisor.ts` → `plugin-scheduler`
- 创建 `packages/base/` bundle

**验收标准**:
- `pnpm build` 成功
- `pnpm start` 启动服务
- 浏览器打开 `http://127.0.0.1:47831` 正常

**依赖**: Task 2, 3, 4

---

### Task 6: 验证与文档（verifier）

**目标**: 端到端验证 + 更新文档

**范围**:
- 创建项目 → 创建 Profile → 创建工单 → 验收交付 → 应用
- 测试沙箱拦截（工单尝试写敏感路径）
- 更新 `README.md` 和 `docs/`

**验收标准**:
- 完整流程跑通
- 沙箱违规被正确拦截和记录
- 文档描述新架构

**依赖**: Task 5

---

## 6. Phase 2 展望

- 用 `dsh-storage` 抽象 domain 存储（支持 Postgres）
- 用 `dsh-attachment` 管理交付物 blob
- 用 `dsh-session` 重构 Run 状态机（事件溯源）
- 支持 Aider / Cursor harness
- 扩展沙箱能力（命令白名单、网络限制）

---

## 7. 风险与约束

### 7.1 兼容性
- **旧数据**: v3 迁移保留旧字段，向后兼容
- **旧 API**: Profile 读取时从 `configJson` 反解

### 7.2 性能
- 沙箱开销：文件访问多一层检查，预计 <5% 影响
- 进程启动：DSH subprocess 启动时间与原生相当

### 7.3 限制
- **Phase 1 只支持 dsh harness**
- 沙箱只限制文件系统，命令/网络留给 Phase 2
- Windows Job 对象需要管理员权限或特殊配置（已知问题）

---

## 8. 决策记录

### 8.1 为什么不用方案 A（保守）？

用户明确要求 "像 DSH 那样完全插件化"，所以选择 Bundle 分层架构。

### 8.2 为什么 Phase 1 只做 dsh？

验证架构可行性，避免过度设计。Aider/Cursor 留给 Phase 2。

### 8.3 为什么禁用 harness 内置审批？

Lachesis 是批量工单系统，用户不可能盯着每个 Run 审批权限。
前置授权 + 自动拦截是唯一可行方案。

---

**设计完成，待实施**
