import { resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { RunSupervisor } from './supervisor.ts'

/** How often the scheduler looks for newly ready Issues. */
export interface Config {
  /** Absolute data directory; Run dsh homes and probes live under it. */
  dataRoot: string
  /** Claim-scan interval in milliseconds. */
  tickIntervalMs?: number
  /** HTTP composition binds worker reads before starting admission. */
  autoStart?: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The Run scheduler. */
    'allmind.scheduler': RunSupervisor
  }
}

/**
 * Claims ready Issues and runs them through the injected harness.
 *
 * The scheduler knows nothing about dsh specifically: it receives a domain
 * service, the process-wide workspace and whichever harness executor the
 * composition provides, so replacing `allmind.harness.dsh` with another
 * implementation needs no change here. The dsh ACP adapter lives in
 * `@allmind/plugin-runtime-dsh` and this package never imports it.
 */
export class AllmindScheduler extends Service {
  static inject: string[] = ['allmind.domain', 'allmind.workspace', 'allmind.harness.dsh']
  static Config: z<Config> = z.object({
    dataRoot: z.string().required(),
    tickIntervalMs: z.number().default(1_000),
    autoStart: z.boolean().default(true),
  })

  /** The supervisor this plugin owns and exposes as `allmind.scheduler`. */
  readonly supervisor: RunSupervisor
  private readonly autoStart: boolean

  constructor(ctx: Context, config: Config) {
    super(ctx, 'allmindScheduler')
    this.autoStart = config.autoStart !== false
    const domain = ctx.get('allmind.domain')
    const workspace = ctx.get('allmind.workspace')
    const harness = ctx.get('allmind.harness.dsh')
    if (!domain) throw new Error('allmind.domain is unavailable')
    if (!workspace) throw new Error('allmind.workspace is unavailable')
    if (!harness) throw new Error('allmind.harness.dsh is unavailable')
    this.supervisor = new RunSupervisor(
      domain,
      workspace,
      resolve(config.dataRoot),
      harness.executor,
      config.tickIntervalMs ?? 1_000,
    )
    this.ctx.provide('allmind.scheduler', this.supervisor)
  }

  [Service.init](): void {
    if (this.autoStart) this.supervisor.start()
    this.ctx.effect(() => () => this.supervisor.stop(), 'allmind.scheduler.stop')
  }
}

export default AllmindScheduler
