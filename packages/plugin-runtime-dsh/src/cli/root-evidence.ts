import type { Duplex } from 'node:stream'
import type { SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'

export interface RootEvidence {
  started: Promise<void>
  drained: Promise<void>
  outcome?: SubprocessOutcome
  spawnFailure?: string
}

/** A private wrapper channel carries at most one start and one terminal record. */
export function readRootEvidence(control: Duplex | undefined): RootEvidence {
  if (!control) throw new Error('CLI root evidence control pipe is unavailable')
  let ready!: () => void, rejectReady!: (error: unknown) => void
  const started = new Promise<void>((resolve, reject) => { ready = resolve; rejectReady = reject })
  const evidence: RootEvidence = { started, drained: Promise.resolve() }
  evidence.drained = (async () => {
    let buffer = '', bytes = 0, sawStart = false, terminal = false
    control.setEncoding('utf8')
    for await (const chunk of control) {
      bytes += Buffer.byteLength(chunk)
      if (bytes > 16 * 1024) throw new Error('CLI root evidence exceeds the channel limit')
      buffer += chunk
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const record = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1)
        if (terminal) throw new Error('CLI root evidence continued after terminal receipt')
        if (record.type === 'started' && !sawStart && Number.isInteger(record.pid) && record.pid > 0) { sawStart = true; ready() }
        else if (record.type === 'root_exit' && sawStart && (record.exitCode === null || Number.isInteger(record.exitCode))
          && (record.signal === null || typeof record.signal === 'string')) {
          terminal = true; evidence.outcome = { exitCode: record.exitCode, signal: record.signal }
        } else if (record.type === 'spawn_failure' && !sawStart && typeof record.message === 'string') {
          terminal = true; evidence.spawnFailure = record.message; rejectReady(new Error(record.message))
        } else throw new Error('CLI root evidence has an invalid lifecycle record')
      }
    }
    if (buffer || (!sawStart && !evidence.spawnFailure)) throw new Error('CLI root evidence ended without a valid startup receipt')
  })().catch(error => { rejectReady(error); throw error })
  void started.catch(() => {})
  void evidence.drained.catch(() => {})
  return evidence
}
