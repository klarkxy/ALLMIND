import { randomUUID } from 'node:crypto'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { RequestPermissionRequest, RequestPermissionResponse, StopReason } from '@agentclientprotocol/sdk'
import type { HarnessDefinition } from '@allmind/contracts'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { connectAcpClient, methods, PROTOCOL_VERSION, type AcpAgent } from '../acp.ts'
import { withDeadline } from '../deadline.ts'
import { EventHub } from '../events.ts'
import { RangeExitUnconfirmedError } from '../errors.ts'
import { assertAbsoluteDirectory, assertIsolatedDshHome } from '../paths.ts'
import { redactText } from '../redaction.ts'
import { assertGrantableRoot, assertSiblingTemp } from '../sandbox.ts'
import { disposeAcpChild, isManagedTerminationOutcome, type SubprocessHost } from '../subprocess.ts'
import { ToolCallTracker } from '../tool-calls.ts'
import type { DeliveryStatus, ExecutorOptions, PermissionAnswer, ProcessFacts, PromptReceipt, RouteSelection, RunEvent, RunHandle, RunOutcome, RunSpec, RunState } from '../types.ts'
import { cliEnv, resolveCliProgram } from './command.ts'
import { readJsonl, streamArgv } from './jsonl.ts'
import { choices, selectRoute } from './selection.ts'
import { parseCursorModels } from './cursor.ts'
import { fileURLToPath } from 'node:url'
import { readRootEvidence, type RootEvidence } from './root-evidence.ts'

/**
 * A managed wrapper kill after a finished prompt is intentional teardown when
 * the CLI root exited 0, or when the job died before any natural root receipt.
 * A nonzero or signaled root, a spawn failure, or an already recorded failure
 * clears the flag so that failure is not reported as delivery.
 */
export function confirmTerminatedAfterPrompt(terminated: boolean, wrapper: SubprocessOutcome | undefined,
  rootEvidence: Pick<RootEvidence, 'outcome' | 'spawnFailure'> | undefined, failure: string | undefined,
  platform: NodeJS.Platform = process.platform): boolean {
  if (!terminated || !wrapper || !isManagedTerminationOutcome(wrapper, platform) || failure || rootEvidence?.spawnFailure) return false
  const root = rootEvidence?.outcome
  if (!root) return true
  return root.exitCode === 0 && root.signal === null
}

export class CliRun implements RunHandle {
  readonly runId = randomUUID()
  readonly events: AsyncIterable<RunEvent>
  readonly done: Promise<RunOutcome>
  private hub = new EventHub<RunEvent>()
  private settle!: (outcome: RunOutcome) => void
  private currentState: RunState = 'starting'
  private delivery: DeliveryStatus = 'none'
  private selection?: RouteSelection
  private id?: string
  private facts?: ProcessFacts
  private command: string[] = []
  private env: NodeJS.ProcessEnv = {}
  private agent?: AcpAgent
  private disconnect?: () => void
  private child?: SubprocessHandle
  private primaryChild?: SubprocessHandle
  private rootEvidence?: RootEvidence
  private children = new Map<SubprocessHandle, { exited: boolean; settled: boolean; terminatedAfterPrompt?: boolean; outcome?: SubprocessOutcome }>()
  private pending = new Map<string, { options: RequestPermissionRequest['options']; resolve: (answer: RequestPermissionResponse) => void }>()
  private readonly toolCalls = new ToolCallTracker()
  private lifetime = new AbortController()
  private chain = Promise.resolve()
  private closing?: Promise<void>
  private failure?: string
  private lastStop?: StopReason
  private sends = 0
  private executable?: { path: string; harnessId: string }
  private spec: RunSpec
  private harness: HarnessDefinition
  private host: SubprocessHost
  private options: ExecutorOptions
  private onClosed: () => void

  constructor(spec: RunSpec, harness: HarnessDefinition, host: SubprocessHost,
    options: ExecutorOptions, onClosed: () => void) {
    this.spec = spec
    this.harness = harness
    this.host = host
    this.options = options
    this.onClosed = onClosed
    this.events = this.hub.iterate()
    this.done = new Promise(resolve => { this.settle = resolve })
  }
  get sessionId(): string | undefined { return this.id }
  get state(): RunState { return this.currentState }
  get deliveryStatus(): DeliveryStatus { return this.delivery }
  get route(): RouteSelection | undefined { return this.selection }
  get processFacts(): ProcessFacts | undefined { return this.facts }
  private stateTo(state: RunState): void { this.currentState = state; this.hub.emit({ type: 'state', state }) }
  private session(id: string): void {
    if (this.id && this.id !== id) throw new Error('CLI changed its native continuation identity')
    if (!this.id) { this.id = id; this.hub.emit({ type: 'session', sessionId: id }) }
  }
  private message(text: string): void {
    this.hub.emit({ type: 'acp_update', sessionId: this.id ?? this.runId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
  }
  async activate(): Promise<void> {
    try {
      assertAbsoluteDirectory('cwd', this.spec.cwd)
      assertIsolatedDshHome(this.spec.dshHome)
      const temp = this.spec.sandbox?.tempRoot ?? join(dirname(this.spec.dshHome), 'cli-tmp')
      if (this.spec.sandbox?.tempRoot) {
        if (!this.spec.sandbox.workspaceRoot) throw new Error('CLI tempRoot requires an explicit workspaceRoot')
        await assertSiblingTemp(this.spec.sandbox.workspaceRoot, temp)
      } else {
        const parent = assertGrantableRoot(dirname(this.spec.dshHome))
        const physical = await realpath(parent)
        if (resolve(physical).toLowerCase() !== resolve(parent).toLowerCase()) throw new Error('CLI temporary parent must not have linked ancestors')
        await mkdir(temp, { recursive: true })
        const info = await lstat(temp)
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('CLI temp directory must not be linked')
      }
      this.env = cliEnv(this.spec, temp)
      const resolved = await withDeadline('CLI executable resolution', this.options.startupTimeoutMs!,
        () => resolveCliProgram(this.harness, this.spec), this.lifetime.signal)
      this.command = resolved.argv
      this.executable = { path: resolved.path, harnessId: this.harness.id }
      this.lifetime.signal.throwIfAborted()
      if (this.harness.protocol === 'acp') {
        const baseCommand = [...this.command]
        if (this.harness.agent === 'cursor' && this.spec.model) {
          const index = this.command.indexOf('acp')
          if (index < 0) throw new Error('Cursor explicit model requires an acp command token')
          this.command.splice(index, 0, '--model', this.spec.model)
        }
        const wrapper = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './child-wrapper.ts' : './child-wrapper.js', import.meta.url))
        const child = this.spawn([process.execPath, wrapper, ...this.command], true)
        this.primaryChild = child
        this.rootEvidence = readRootEvidence(child.control)
        const connection = connectAcpClient(child, {
          onUpdate: notification => { this.toolCalls.observe(notification.update); this.hub.emit({ type: 'acp_update', ...notification }) },
          onPermission: (request, requestId) => this.permission(request, requestId),
        })
        this.agent = connection.agent
        this.disconnect = () => connection.close()
        await withDeadline('CLI ACP startup', this.options.startupTimeoutMs!, async signal => Promise.race([ (async () => {
          await this.rootEvidence!.started
          await this.agent!.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: this.harness.agent === 'cursor' ? { _meta: { parameterizedModelPicker: true } } : {} }, { cancellationSignal: signal })
          const session = await this.agent!.request(methods.agent.session.new, { cwd: this.spec.cwd, mcpServers: [],
            ...(this.harness.agent === 'grok' ? { _meta: { yoloMode: false } } : {}) }, { cancellationSignal: signal })
          this.session(session.sessionId)
          let cursorCatalog: Map<string, string> | undefined
          if (this.harness.agent === 'cursor' && this.spec.model
            && !choices(session.configOptions?.find(o => o.id === 'model')).some(o => o.value === this.spec.model)) {
            cursorCatalog = await this.cursorModels(baseCommand, signal)
            this.child = child
            this.facts!.controlChannelPresent = child.control !== undefined
          }
          this.selection = await selectRoute(this.agent!, this.harness.agent, this.spec, session, signal, cursorCatalog)
        })(), child.done.then(outcome => { throw new Error(`CLI process exited during ACP startup (${outcome.exitCode ?? outcome.signal})`) }) ]), this.lifetime.signal)
      } else {
        if (this.spec.reasoningEffort && !this.harness.effortValues?.includes(this.spec.reasoningEffort)) {
          throw new Error(`${this.harness.name} does not support effort ${this.spec.reasoningEffort}`)
        }
        // A capability query returns fixed CLI options without spending a model turn.
        this.selection = { provider: this.spec.provider, model: this.spec.model, modelOptionValue: this.spec.model,
          reasoningEffort: this.spec.reasoningEffort, configOptions: [{ id: 'reasoning_effort', name: 'Reasoning effort', type: 'select',
            currentValue: this.spec.reasoningEffort ?? '', options: (this.harness.effortValues ?? []).map(value => ({ value, name: value })) }] }
      }
      this.lifetime.signal.throwIfAborted()
      this.hub.emit({ type: 'route', route: this.selection! })
      this.stateTo('ready')
    } catch (error) { await this.fail(error); throw error }
  }
  private async cursorModels(command: string[], signal: AbortSignal): Promise<Map<string, string>> {
    const index = command.indexOf('acp')
    if (index < 0) throw new Error('Cursor composite models require an acp command token for model discovery')
    const argv = [...command.slice(0, index), /^(?:agent|agent\.exe)$/i.test(basename(command[0]!)) ? 'models' : '--list-models']
    const child = this.spawn(argv)
    child.stdin?.end()
    let output = '', bytes = 0
    const read = (async () => {
      if (!child.stdout) throw new Error('Cursor model discovery has no stdout pipe')
      child.stdout.setEncoding('utf8')
      for await (const chunk of child.stdout) {
        bytes += Buffer.byteLength(chunk)
        if (bytes > 2 * 1024 * 1024) throw new Error('Cursor model catalog exceeds the output limit')
        output += chunk
      }
    })()
    await read
    if (!await child.waitForExit(signal)) throw new RangeExitUnconfirmedError('Cursor model discovery range exit is unconfirmed')
    this.children.get(child)!.exited = true
    await this.recordExit(child)
    const outcome = await child.done
    if (outcome.exitCode !== 0 || outcome.signal) throw new Error(`Cursor model discovery exited unsuccessfully (${outcome.exitCode ?? outcome.signal})`)
    const models = parseCursorModels(output)
    if (!models.size) throw new Error('Cursor model discovery returned no model IDs')
    return models
  }
  private spawn(argv: string[], control = false): SubprocessHandle {
    const child = this.host.spawn({ argv, cwd: this.spec.cwd, env: this.env, graceMs: this.options.disposeGraceMs!,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 }, ...(control ? { control: 'pipe' as const } : {}) } })
    this.child = child
    // A fast CLI error may close stdin before the prompt write drains. Its
    // stdout/exit evidence reports the failure; do not crash the service on EPIPE.
    child.stdin?.on('error', () => {})
    const record: { exited: boolean; settled: boolean; terminatedAfterPrompt?: boolean; outcome?: SubprocessOutcome } = { exited: false, settled: false }
    this.children.set(child, record)
    void child.done.then(outcome => { record.settled = true; record.outcome = outcome }, () => { record.settled = true })
    this.facts = { controlChannelPresent: child.control !== undefined, stdinDisposition: 'pipe', stdoutDisposition: 'pipe', stderrDisposition: 'collect',
      sandbox: { boundaryMode: 'trusted-host', mode: 'workspace-write', workspaceRoot: this.spec.sandbox?.workspaceRoot ?? this.spec.cwd,
        harnessEnforcement: 'trusted-host', toolEnforcement: 'unknown', denialSignatures: [] },
      ...(this.executable ? { executable: this.executable } : {}) }
    return child
  }
  private async permission(request: RequestPermissionRequest, requestId: string): Promise<RequestPermissionResponse> {
    const kind = this.spec.permissionMode === 'allow-once' ? 'allow_once' : this.spec.permissionMode === 'reject-once' ? 'reject_once' : undefined
    if (kind) {
      const option = request.options.find(o => o.kind === kind)
      if (!option) {
        this.lifetime.abort(new Error(`${this.harness.name} does not advertise ${kind} permission`))
        return { outcome: { outcome: 'cancelled' } }
      }
      return { outcome: { outcome: 'selected', optionId: option.optionId } }
    }
    const options = request.options.filter(o => ['allow_once', 'reject_once'].includes(o.kind))
    if (!options.length) {
      this.lifetime.abort(new Error(`${this.harness.name} does not advertise one-time permission options`))
      return { outcome: { outcome: 'cancelled' } }
    }
    const merged = this.toolCalls.merge(request.toolCall)
    this.stateTo('awaiting_permission')
    this.hub.emit({ type: 'permission', requestId, sessionId: request.sessionId, toolCallId: request.toolCall.toolCallId,
      ...(merged.kind !== undefined ? { toolKind: merged.kind } : {}),
      ...(merged.title ? { title: redactText(merged.title) } : {}),
      ...(merged.locations !== undefined ? { locations: merged.locations } : {}),
      ...(merged.rawInput !== undefined ? { rawInput: merged.rawInput } : {}),
      ...(merged.argumentsFromContent !== undefined ? { argumentsFromContent: merged.argumentsFromContent } : {}),
      ...(merged.diffPaths !== undefined ? { diffPaths: merged.diffPaths } : {}),
      options: options.map(o => ({ optionId: o.optionId, name: o.name, kind: o.kind })) })
    return await new Promise(resolve => this.pending.set(requestId, { options, resolve }))
  }
  async answerPermission(requestId: string, answer: PermissionAnswer): Promise<void> {
    const pending = this.pending.get(requestId)
    if (!pending) throw new Error('No such pending CLI permission')
    if ('optionId' in answer && !pending.options.some(o => o.optionId === answer.optionId && ['allow_once', 'reject_once'].includes(o.kind))) {
      throw new Error('CLI permissions require an advertised one-time option')
    }
    this.pending.delete(requestId)
    pending.resolve({ outcome: 'optionId' in answer ? { outcome: 'selected', optionId: answer.optionId } : { outcome: 'cancelled' } })
    this.stateTo('prompting')
  }
  send(text: string): Promise<PromptReceipt> {
    const send = this.chain.then(() => this.sendOnce(text))
    this.chain = send.then(() => {}, () => {})
    return send
  }
  private async sendOnce(text: string): Promise<PromptReceipt> {
    if (this.closing || this.failure) throw new Error(`Cannot send on CLI Run in state ${this.state}`)
    if (this.sends && !this.id) throw new Error('CLI returned no native resume identity; continuation refused')
    this.sends++
    this.delivery = 'none'
    this.stateTo('prompting')
    try {
      let stop: StopReason = 'end_turn'
      await withDeadline('CLI prompt', this.options.promptTimeoutMs!, async signal => {
        if (this.agent) {
          stop = (await Promise.race([this.agent.request(methods.agent.session.prompt, { sessionId: this.id!, prompt: [{ type: 'text', text }] },
            { cancellationSignal: signal }), this.child!.done.then(outcome => { throw new Error(`CLI process exited during ACP prompt (${outcome.exitCode ?? outcome.signal})`) })])).stopReason
        } else {
          if (this.spec.permissionMode === 'reject-once') throw new Error('CLI capability probes cannot send prompts')
          const protocol = this.harness.protocol as 'codex' | 'agy'
          const child = this.spawn(streamArgv(this.command, protocol, this.spec, this.id))
          const output = readJsonl(child, protocol, text => this.message(text), id => this.session(id), diagnostic =>
            this.hub.emit({ type: 'log', stream: 'stderr', text: redactText(diagnostic) }))
          child.stdin!.end(protocol === 'codex' ? text : JSON.stringify({ event: 'user', message: { role: 'user', content: text } }) + '\n', 'utf8')
          await output
          if (!await child.waitForExit(signal)) throw new RangeExitUnconfirmedError('CLI managed range exit is unconfirmed')
          this.children.get(child)!.exited = true
          await this.recordExit(child)
          const outcome = await child.done
          if (outcome.exitCode !== 0 || outcome.signal) throw new Error(`CLI exited unsuccessfully (${outcome.exitCode ?? outcome.signal})`)
        }
      }, this.lifetime.signal)
      this.lifetime.signal.throwIfAborted()
      this.lastStop = stop
      if (stop === 'end_turn') this.delivery = 'pending_acceptance'
      this.stateTo(stop === 'end_turn' ? 'prompt_ended' : 'ready')
      this.hub.emit({ type: 'prompt_ended', stopReason: stop })
      return { stopReason: stop, promptEnded: true }
    } catch (error) { await this.fail(error); throw error }
  }
  async cancel(): Promise<void> {
    this.failure = 'CLI Run cancelled'
    this.delivery = 'none'
    this.lifetime.abort(new Error(this.failure))
    for (const pending of this.pending.values()) pending.resolve({ outcome: { outcome: 'cancelled' } })
    this.pending.clear()
    if (this.agent && this.id) await withDeadline('CLI cancel', this.options.closeTimeoutMs!, () => this.agent!.notify(methods.agent.session.cancel, { sessionId: this.id! })).catch(() => {})
    await this.close()
  }
  private async fail(error: unknown): Promise<void> {
    this.failure ??= redactText(error instanceof Error ? error.message : String(error)).slice(0, 2000)
    this.delivery = 'none'
    await this.close()
  }
  close(): Promise<void> {
    this.closing ??= this.closeOnce()
    return this.closing
  }
  private async recordExit(child: SubprocessHandle): Promise<void> {
    const record = this.children.get(child)!
    let outcome: SubprocessOutcome | undefined
    try { outcome = await child.done; record.outcome = outcome }
    catch (error) { this.failure ??= redactText(error instanceof Error ? error.message : String(error)).slice(0, 2000) }
    const stderr = child.collected.stderr?.readFrom(0).text
    if (stderr) this.hub.emit({ type: 'log', stream: 'stderr', text: redactText(stderr) })
    this.hub.emit({ type: 'process_exit', exitCode: outcome?.exitCode ?? null, signal: outcome?.signal ?? null, rangeExited: record.exited })
  }
  private async closeOnce(): Promise<void> {
    this.stateTo('closing')
    this.lifetime.abort(new Error('CLI Run closed'))
    for (const pending of this.pending.values()) pending.resolve({ outcome: { outcome: 'cancelled' } })
    this.pending.clear()
    if (this.agent && this.id) await withDeadline('CLI session close', this.options.closeTimeoutMs!, () =>
      this.agent!.request(methods.agent.session.close, { sessionId: this.id! })).catch(() => {})
    const errors: unknown[] = []
    for (const [child, record] of this.children) {
      if (record.exited) continue
      try {
        await disposeAcpChild(child, this.options.disposeEofGraceMs!, this.options.disposeTimeoutMs!, () => {
          if (this.harness.protocol === 'acp' && this.lastStop === 'end_turn' && this.delivery === 'pending_acceptance'
            && !this.failure && !record.settled) record.terminatedAfterPrompt = true
        })
        record.exited = true
        await this.recordExit(child)
      } catch (error) { errors.push(error) }
    }
    this.disconnect?.()
    if (this.rootEvidence) {
      try { await withDeadline('CLI root evidence drain', this.options.disposeTimeoutMs!, () => this.rootEvidence!.drained) }
      catch (error) { this.failure ??= redactText(error instanceof Error ? error.message : String(error)) }
      if (this.rootEvidence.spawnFailure) this.failure ??= redactText(this.rootEvidence.spawnFailure)
      const root = this.rootEvidence.outcome
      if (root && (root.exitCode !== 0 || root.signal)) this.failure ??= `CLI root exited unsuccessfully (${root.exitCode ?? root.signal})`
    }
    const records = [...this.children.values()]
    if (errors.length) this.failure ??= 'CLI managed range exit is unconfirmed'
    for (const record of records) record.terminatedAfterPrompt = confirmTerminatedAfterPrompt(
      record.terminatedAfterPrompt === true, record.outcome, this.rootEvidence, this.failure) || undefined
    const failedExit = records.find(r => r.outcome && !r.terminatedAfterPrompt && (r.outcome.exitCode !== 0 || r.outcome.signal))
    if (failedExit) this.failure ??= `CLI exited unsuccessfully (${failedExit.outcome!.exitCode ?? failedExit.outcome!.signal})`
    const rangeExited = records.every(r => r.exited)
    if (this.failure) this.delivery = 'none'
    this.stateTo(this.failure ? 'failed' : 'closed')
    const last = failedExit?.outcome ?? (this.primaryChild ? this.children.get(this.primaryChild)?.outcome : records.at(-1)?.outcome)
    this.settle({ state: this.state, deliveryStatus: this.delivery, exitCode: last?.exitCode ?? (records.length ? null : 0),
      signal: last?.signal ?? null, rangeExited, stopReason: this.lastStop, error: this.failure,
      ...(records.some(r => r.terminatedAfterPrompt) ? { terminatedAfterPrompt: true } : {}) })
    this.hub.end()
    this.onClosed()
    if (errors.length) throw new RangeExitUnconfirmedError('CLI teardown left managed range exit unconfirmed', { cause: new AggregateError(errors) })
  }
}
