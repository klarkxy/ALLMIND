# 私有原生 DSH 的执行边界调整候选

状态补充（P4b / ADR 0002）：whole-range 外层边界已从运行时移除；DSH 固定 native-tools，CLI 固定 trusted-host。本文件保留为决策记录。

状态：用户已明确批准，施工与实机验证完成。十张原生工单应用成功；工具正反向写入及取消退出验证通过。仅显式 native-tools 配置使用该模式，没有自动回退。最终证据见 phase1-acceptance-2026-10-04.md。

## 已确认的阻塞

在 `.lachesis/native-tool-preflight-1791079078278`，固定包内 DSH 0.1.7-alpha.2、私有 Home、原生 ACP 与 OCG mimo-v2.6-flash 均启动成功。原生 `write` 工具写入成功；原生 `pwsh` 工具在执行命令前返回 `SetNamedSecurityInfoW failed (Win32 5): grantWrite(.../box/work)`。没有原生终端输出，也没有以其他工具代替。受管进程范围最终 `rangeExited:true`。

外层 ACL restricted token 只得到写入 capability，不能替内层 DSH 建立其 shell 的 workspace/temp ACL。固定 SDK 的 shell 内层需要 caller WRITE_OWNER。给 worker 增加该权限会改变安全边界；不采用。为 workspace 预授予 SID 也不能完整解决内层随机临时目录的授权和撤销，不以继续补权限实现双重包裹。

## 建议的具体方案

1. 将包内原生 DSH harness 视为受信任的本地运行时，由 Lachesis 的原生 Windows Job 管理完整进程范围、取消和退出证明。保留 stdin/stdout ACP、显式模型路由及所有恢复 fence。
2. DSH 的文件/终端工具继续使用其原生 workspace-write 沙箱。调用工具时由受信任 harness 建立和撤销原生 workspace/temp capability；不禁用工具沙箱，不向工具子进程授予 WRITE_OWNER/DAC。
3. harness 的 HOME、USERPROFILE、DSH_HOME、AppData、XDG 和 TMP/TEMP/TMPDIR 全部指向 `execution/<id>/{box,tmp}` 私有范围；配置仅来自服务-owned 克隆，不安装到或改写全局 DSH。harness 启动前的 caller ACL 准备仅针对本次新建的私有目录。
4. 仅 `dsh + workspace-write + trusted-host` 可采用该模式。Windows read-only 与 full 继续在领取前拒绝。运行记录分别描述受信任 harness 的 Job 管理与工具的 partial enforcement，不将工具沙箱写成 harness 的全范围 OS 写入限制。
5. 配置摘要、输入绑定、SQLite 预约、磁盘记账、交付→审阅→集成验证→显式应用和确认退出后的回收保持同一流程。tmp 的全部随机子目录计入同一 Run 并随父目录回收。
6. 每个 Run 领取时冻结明确的边界模式；切换或回退仅影响新 Run，活动进程范围继续按其原模式管理，不进行自动 fallback。

## 需要确认的实际变化

DSH harness 自身不再套外层 restricted token，因此 OS 不再把其所有库代码的写入强制限制到 Run；依靠受信任的固定原生运行时与私有路径配置。原生工具仍受 SDK 沙箱约束，其他工单、控制记录和交付目录的拒写需要实测。原方案约束的是整个 harness 范围，二者不可等同。

确认后先跑一张原生工具预检，证明文件和终端均成功、原生文件及终端工具对 peer/control 的写入被拒绝、临时目录私有、取消和后代退出确认；再进行约十张 Mimo 工单及组合验收。工具拒写不能证明 harness 的任意库代码受到全范围拒写。若预检失败，保持失败证据并修订，不跳过工具检查。

## 回退

保留现有 whole-range 路径及测试；本地候选变更可回退到当前外层隔离行为。未确认退出的数据不删除；全局 DSH 始终不参与。此候选不包含依赖升级、全局 ACL 修改、发布或部署。
