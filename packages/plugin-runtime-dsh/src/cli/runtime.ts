import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_HARNESS_ID, getHarness } from '@allmind/contracts'
import { DshAcpRuntime } from '../executor.ts'
import { classifyRuntimeEnvironmentError, ExecutionPolicyError, RangeExitUnconfirmedError } from '../errors.ts'
import { finiteTimeout, withDeadline } from '../deadline.ts'
import { SubprocessHost } from '../subprocess.ts'
import { pinnedDshBin } from '../command.ts'
import { redactText } from '../redaction.ts'
import type { CliProgramSource, DshAcpExecutor, ExecutableInspection, ExecutionPolicyRequest, ExecutionPolicySupport, ExecutorOptions, RunHandle, RunSpec, RuntimeReadiness } from '../types.ts'
import type { ResolvedCliProgram } from './command.ts'
import { DSH_VERSION } from '../types.ts'
import { cliEnv, resolveCliProgram } from './command.ts'
import { CliRun } from './run.ts'

/** Launch checks run the resolved program briefly; they never open a session. */
const EXECUTABLE_LAUNCH_TIMEOUT_MS = 15_000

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
    if (policy.requireFull) return {
      supported: false, diagnostic: 'Full isolation is no longer supported; local CLI harnesses run trusted-host' }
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
      await withDeadline('CLI command readiness', this.options.startupTimeoutMs!, () => resolveCliProgram(getHarness(spec.harnessId!)!, spec))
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
  /**
   * Resolve the harness program and run its version args in a managed range.
   * The launch check spawns no session and sends no prompt; an unconfirmed
   * range exit fences the runtime exactly like a Run's.
   */
  async inspectExecutable(harnessId: string, config: Record<string, unknown> = {}): Promise<ExecutableInspection> {
    const checkedAt = new Date().toISOString()
    const missing = (detail: string): ExecutableInspection => ({
      harnessId, checkedAt,
      program: { status: 'missing', path: null, argv: null, source: null, detail: redactText(detail).slice(0, 2_000) },
      launch: { status: 'skipped', version: null, exitCode: null, detail: 'program did not resolve' },
    })
    const harness = getHarness(harnessId)
    if (!harness) return missing(`Unknown harness ID ${harnessId}`)
    if (harness.protocol === 'dsh') {
      const path = pinnedDshBin()
      const found = existsSync(path)
      return {
        harnessId, checkedAt,
        program: { status: found ? 'found' : 'missing', path, argv: found ? [process.execPath, path] : null,
          source: 'pinned' as CliProgramSource, detail: found ? null : 'Pinned package-local dsh runtime is absent' },
        launch: { status: 'skipped', version: DSH_VERSION, exitCode: null, detail: 'pinned package; not executed' },
      }
    }
    this.assertOpenRange()
    let resolved: ResolvedCliProgram
    try {
      resolved = await resolveCliProgram(harness, { harnessConfig: config })
    } catch (error) {
      return missing(error instanceof Error ? error.message : String(error))
    }
    if (this.closing) {
      return {
        harnessId, checkedAt,
        program: { status: 'found', path: resolved.path, argv: resolved.programArgv, source: resolved.source, detail: null },
        launch: { status: 'skipped', version: null, exitCode: null, detail: 'executor is closing' },
      }
    }
    const launch = await this.launchVersionCheck(harness, resolved, config).catch((error: unknown) => {
      if (error instanceof RangeExitUnconfirmedError) { this.fence(); throw error }
      return { status: 'failed' as const, version: null, exitCode: null, detail: redactText(error instanceof Error ? error.message : String(error)).slice(0, 2_000) }
    })
    return {
      harnessId, checkedAt,
      program: { status: 'found', path: resolved.path, argv: resolved.programArgv, source: resolved.source, detail: null },
      launch,
    }
  }
  private async launchVersionCheck(
    harness: NonNullable<ReturnType<typeof getHarness>>,
    resolved: { programArgv: string[] },
    config: Record<string, unknown>,
  ): Promise<ExecutableInspection['launch']> {
    const root = await mkdtemp(join(tmpdir(), 'allmind-exec-probe-'))
    let rangeExited = true
    try {
      await this.host.start()
      const env = cliEnv({ cwd: root, dshHome: root, provider: '', model: '', harnessId: harness.id, harnessConfig: config }, root)
      const argv = [...resolved.programArgv, ...(harness.versionArgs ?? ['--version'])]
      const spawned = this.host.spawn({ argv, cwd: root, env, graceMs: this.options.disposeGraceMs!,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } } })
      rangeExited = false
      spawned.stdin?.on('error', () => {})
      spawned.stdin?.end()
      let stdout = ''
      let bytes = 0
      const read = (async () => {
        if (!spawned.stdout) return
        spawned.stdout.setEncoding('utf8')
        for await (const chunk of spawned.stdout) {
          bytes += Buffer.byteLength(chunk)
          if (bytes > 64 * 1024) break
          stdout += chunk
        }
      })()
      const exited = await withDeadline('CLI launch check', EXECUTABLE_LAUNCH_TIMEOUT_MS,
        (signal) => spawned.waitForExit(signal)).catch((error: unknown) => {
        if (error instanceof RangeExitUnconfirmedError) throw error
        return false
      })
      if (!exited) {
        let confirmed = false
        try {
          spawned.terminate()
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), this.options.disposeTimeoutMs!)
          try {
            confirmed = await spawned.waitForExit(controller.signal)
          } finally {
            clearTimeout(timer)
          }
        } catch (error) {
          // Observation or termination failure is not a classified client failure:
          // the managed range may still be alive, so keep the probe directory.
          if (error instanceof RangeExitUnconfirmedError) throw error
          throw new RangeExitUnconfirmedError('CLI launch check range exit is unconfirmed', { cause: error })
        }
        if (!confirmed) throw new RangeExitUnconfirmedError('CLI launch check range exit is unconfirmed')
        rangeExited = true
        return { status: 'failed' as const, version: null, exitCode: null, detail: 'version check timed out' }
      }
      rangeExited = true
      const outcome = await spawned.done.then(value => value, () => undefined)
      await read.catch(() => {})
      const stderr = spawned.collected.stderr?.readFrom(0).text ?? ''
      const version = /\d+\.\d+(?:\.\d+)?(?:[-+.\w]*)?/.exec(stdout)?.[0]
        ?? /\d+\.\d+(?:\.\d+)?(?:[-+.\w]*)?/.exec(stderr)?.[0] ?? null
      // Confirmed exit only proves the range is empty. A bad or missing status is still a failed launch.
      if (!outcome || outcome.exitCode !== 0 || outcome.signal) {
        const detail = !outcome
          ? 'version check outcome is unavailable'
          : outcome.signal
            ? `version check exited on signal ${outcome.signal}`
            : `version check exited ${String(outcome.exitCode)}`
        return { status: 'failed' as const, version, exitCode: outcome?.exitCode ?? null, detail }
      }
      return { status: 'passed' as const, version, exitCode: outcome.exitCode,
        detail: version === null ? 'no version token in output' : null }
    } finally {
      // Never remove a directory a still-running managed range may use.
      if (rangeExited) await rm(root, { recursive: true, force: true }).catch(() => {})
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
