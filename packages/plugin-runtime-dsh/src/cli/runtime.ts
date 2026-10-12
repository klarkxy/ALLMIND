import { DEFAULT_HARNESS_ID, getHarness } from '@lachesis/contracts'
import { DshAcpRuntime } from '../executor.ts'
import { classifyRuntimeEnvironmentError, ExecutionPolicyError, RangeExitUnconfirmedError } from '../errors.ts'
import { finiteTimeout, withDeadline } from '../deadline.ts'
import { SubprocessHost } from '../subprocess.ts'
import type { DshAcpExecutor, ExecutionPolicyRequest, ExecutionPolicySupport, ExecutorOptions, RunHandle, RunSpec, RuntimeReadiness } from '../types.ts'
import { resolveCliCommand } from './command.ts'
import { CliRun } from './run.ts'

/** Native DSH retains its pinned adapter; other catalog entries use local CLIs. */
export class LocalHarnessRuntime implements DshAcpExecutor {
  private readonly dsh: DshAcpRuntime
  private readonly host = new SubprocessHost()
  private readonly live = new Set<RunHandle>()
  private readonly options: ExecutorOptions
  private closing = false
  private epoch = 0
  private shutdown?: Promise<void>
  private rangeUnconfirmed = false
  private fence(): void {
    this.rangeUnconfirmed = true
    this.closing = true
    this.epoch++
  }
  private assertOpenRange(): void {
    if (this.rangeUnconfirmed) throw new RangeExitUnconfirmedError('A prior local harness range has unconfirmed exit; restart the runtime before dispatching')
  }
  constructor(options: ExecutorOptions = {}) {
    this.options = { ...options,
      startupTimeoutMs: finiteTimeout('startupTimeoutMs', options.startupTimeoutMs, 120_000),
      promptTimeoutMs: finiteTimeout('promptTimeoutMs', options.promptTimeoutMs, 30 * 60_000),
      closeTimeoutMs: finiteTimeout('closeTimeoutMs', options.closeTimeoutMs, 5000),
      disposeGraceMs: finiteTimeout('disposeGraceMs', options.disposeGraceMs, 3000),
      disposeEofGraceMs: finiteTimeout('disposeEofGraceMs', options.disposeEofGraceMs, 1000),
      disposeTimeoutMs: finiteTimeout('disposeTimeoutMs', options.disposeTimeoutMs, 13_000) }
    this.dsh = new DshAcpRuntime({ ...options, bindProcessExit: false })
    if (options.bindProcessExit !== false) {
      const shutdown = () => { void this.closeAll().catch(() => {}) }
      process.prependListener('SIGINT', shutdown)
      process.prependListener('SIGTERM', shutdown)
    }
  }
  executionPolicySupport(policy: ExecutionPolicyRequest): ExecutionPolicySupport {
    if (this.rangeUnconfirmed) return { supported: false, diagnostic: 'A prior local harness range has unconfirmed exit; runtime restart required' }
    const harness = getHarness(policy.harnessId ?? DEFAULT_HARNESS_ID)
    if (!harness) return { supported: false, diagnostic: 'Unknown harness ID' }
    if (harness.protocol === 'dsh') return this.dsh.executionPolicySupport(policy)
    if (policy.accessMode !== 'workspace-write' || policy.requireFull) return {
      supported: false, diagnostic: 'Local CLI harnesses require workspace-write trusted-host execution; read-only and full confinement are unavailable' }
    if ((harness.protocol === 'agy' || harness.protocol === 'codex') && policy.attendance === 'manual') return {
      supported: false, diagnostic: `${harness.name} print mode requires bounded unattended execution` }
    return { supported: true, diagnostic: null }
  }
  private validate(spec: Pick<RunSpec, 'harnessId' | 'sandbox'>): void {
    const support = this.executionPolicySupport({ harnessId: spec.harnessId,
      accessMode: spec.sandbox?.accessMode ?? (spec.sandbox?.mode === 'read-only' ? 'read-only' : 'workspace-write'), requireFull: spec.sandbox?.requireFull ?? false })
    if (!support.supported) throw new ExecutionPolicyError(support.diagnostic!)
    if (spec.sandbox?.boundaryMode !== 'trusted-host') throw new ExecutionPolicyError('Local CLI harnesses require an explicit trusted-host boundary')
    if (spec.sandbox?.mode && spec.sandbox.mode !== 'workspace-write') throw new ExecutionPolicyError('Local CLI harnesses support only workspace-write')
  }
  async checkReadiness(spec: Pick<RunSpec, 'cwd' | 'dshHome' | 'sandbox' | 'harnessId' | 'harnessConfig'>): Promise<RuntimeReadiness> {
    this.assertOpenRange()
    if (!spec.harnessId || spec.harnessId === DEFAULT_HARNESS_ID) {
      try { return await this.dsh.checkReadiness(spec) }
      catch (error) { if (error instanceof RangeExitUnconfirmedError) this.fence(); throw error }
    }
    this.validate(spec)
    if (this.closing) return { ready: false, code: 'executor_closing', diagnostic: 'executor is closing' }
    try {
      await withDeadline('CLI command readiness', this.options.startupTimeoutMs!, () => resolveCliCommand(getHarness(spec.harnessId!)!, spec))
      // Resolution is model-free. Native Job support is checked by host.start().
      await this.host.start()
      this.assertOpenRange()
      return { ready: true, code: null, diagnostic: null }
    } catch (error) {
      if (error instanceof RangeExitUnconfirmedError) { this.fence(); throw error }
      const host = classifyRuntimeEnvironmentError(error)
      if (host) throw host
      return { ready: false, code: 'cli_command_unavailable', diagnostic: error instanceof Error ? error.message : String(error) }
    }
  }
  async start(spec: RunSpec): Promise<RunHandle> {
    this.assertOpenRange()
    if (this.closing) throw new Error('executor is closing')
    if (!spec.harnessId || spec.harnessId === DEFAULT_HARNESS_ID) {
      try {
        const run = await this.dsh.start(spec)
        void run.done.then(outcome => { if (!outcome.rangeExited) this.fence() })
        return run
      } catch (error) { if (error instanceof RangeExitUnconfirmedError) this.fence(); throw error }
    }
    this.validate(spec)
    const harness = getHarness(spec.harnessId)!
    if ((harness.protocol === 'agy' || harness.protocol === 'codex') && spec.permissionMode !== 'allow-once' && spec.permissionMode !== 'reject-once') {
      throw new ExecutionPolicyError(`${harness.name} requires allow-once unattended mode; manual approval is unavailable`)
    }
    const epoch = this.epoch
    try { await this.host.start() } catch (error) { throw classifyRuntimeEnvironmentError(error) ?? error }
    if (this.closing || epoch !== this.epoch) throw new Error('executor is closing')
    const run = new CliRun(spec, harness, this.host, this.options, () => this.live.delete(run))
    this.live.add(run)
    void run.done.then(outcome => { if (!outcome.rangeExited) this.fence() })
    try { await run.activate() }
    catch (error) { if (error instanceof RangeExitUnconfirmedError) this.fence(); throw error }
    return run
  }
  closeAll(): Promise<void> {
    this.shutdown ??= this.closeOnce().finally(() => { this.shutdown = undefined })
    return this.shutdown
  }
  private async closeOnce(): Promise<void> {
    this.closing = true
    this.epoch++
    const closed = await Promise.allSettled([...this.live].map(run => run.close()))
    const services = await Promise.allSettled([this.dsh.closeAll(),
      withDeadline('CLI subprocess host disposal', this.options.disposeTimeoutMs!, () => this.host.dispose())])
    closed.push(...services)
    const errors = closed.filter(r => r.status === 'rejected').map(r => (r as PromiseRejectedResult).reason)
    if (services[1]?.status === 'rejected' || errors.some(error => error instanceof RangeExitUnconfirmedError)) this.fence()
    if (this.rangeUnconfirmed) errors.push(new RangeExitUnconfirmedError('A prior local harness range remains unconfirmed; runtime restart required'))
    this.closing = this.rangeUnconfirmed
    if (errors.length) throw new AggregateError(errors, 'Local harness shutdown failed')
  }
}
