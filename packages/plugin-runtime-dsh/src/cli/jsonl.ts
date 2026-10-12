import { StringDecoder } from 'node:string_decoder'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'

type ObjectValue = Record<string, any>
export interface StreamResult { sessionId?: string; completed: boolean }
const MAX_LINE = 1024 * 1024

function sessionId(value: ObjectValue): string | undefined {
  for (const key of ['conversation_id', 'conversationId']) if (typeof value[key] === 'string' && value[key]) return value[key]
  for (const key of ['init', 'step_update', 'result']) {
    if (value[key] && typeof value[key] === 'object') { const found = sessionId(value[key]); if (found) return found }
  }
  return undefined
}
function resultText(value: ObjectValue): string {
  for (const key of ['response', 'result', 'text', 'message']) {
    if (typeof value[key] === 'string') return value[key]
    if (value[key] && typeof value[key] === 'object') { const text = resultText(value[key]); if (text) return text }
  }
  return Array.isArray(value.content) ? value.content.map((c: any) => c.text ?? '').join('') : ''
}

/** Strict bounded JSONL: a partial line or malformed record invalidates the turn. */
export async function readJsonl(child: SubprocessHandle, protocol: 'codex' | 'agy', text: (text: string) => void,
  session: (id: string) => void, diagnostic: (message: string) => void = () => {}): Promise<StreamResult> {
  if (!child.stdout) throw new Error('CLI stdout pipe is unavailable')
  const decoder = new StringDecoder('utf8')
  let buffer = '', completed = false, id: string | undefined, emitted = false
  const record = (line: string): void => {
    if (!line.trim()) return
    if (line.length > MAX_LINE) throw new Error('CLI JSONL record exceeds the line limit')
    const value: ObjectValue = JSON.parse(line)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CLI JSONL record is not an object')
    if (completed) throw new Error('CLI emitted records after its terminal result')
    if (protocol === 'codex') {
      if (value.type === 'thread.started' && typeof value.thread_id === 'string' && value.thread_id) { id = value.thread_id; session(id) }
      if (value.type === 'item.completed' && value.item?.type === 'agent_message' && typeof value.item.text === 'string') text(value.item.text)
      if (value.type === 'error') diagnostic(`Codex diagnostic: ${JSON.stringify(value.error ?? value.message ?? value)}`)
      if (value.type === 'turn.failed') throw new Error(`Codex turn failed: ${JSON.stringify(value.error ?? value.message ?? value)}`)
      if (value.type === 'turn.completed') completed = true
    } else {
      const found = sessionId(value)
      if (found) { id = found; session(found) }
      const delta = value.step_update?.text_delta ?? value.text_delta ?? value.delta
      if (typeof delta === 'string' && delta) { emitted = true; text(delta) }
      if (value.event === 'result' || ['result', 'final', 'turn_complete', 'completed'].includes(value.type)
        || (value.status && ('response' in value || 'error' in value))) {
        const result = value.result && typeof value.result === 'object' ? value.result : value
        if (result.status !== 'SUCCESS' || result.error) throw new Error(`Antigravity turn failed: ${result.error ?? result.status ?? 'missing status'}`)
        if (!emitted) { const output = resultText(result); if (output) text(output) }
        completed = true
      }
    }
  }
  for await (const chunk of child.stdout) {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let end: number
    while ((end = buffer.indexOf('\n')) >= 0) { record(buffer.slice(0, end)); buffer = buffer.slice(end + 1) }
    if (buffer.length > MAX_LINE) throw new Error('CLI JSONL record exceeds the line limit')
  }
  buffer += decoder.end()
  if (buffer.trim()) throw new Error('CLI JSONL ended with a truncated record')
  if (!completed) throw new Error('CLI ended without a terminal success result')
  return { sessionId: id, completed }
}

export function streamArgv(command: string[], protocol: 'codex' | 'agy', spec: { cwd: string; model: string; reasoningEffort?: string }, id?: string): string[] {
  if (protocol === 'codex') return [...command, 'exec', '--json', '--ignore-user-config', '-c', 'cli_auth_credentials_store="auto"',
    '--approve-for-me', '--skip-git-repo-check', '--thread-source', 'subagent', '-C', spec.cwd,
    ...spec.model ? ['-m', spec.model] : [], ...spec.reasoningEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(spec.reasoningEffort)}`] : [],
    ...id ? ['resume', id] : [], '-']
  return [...command, ...spec.model ? ['--model', spec.model] : [], ...spec.reasoningEffort ? ['--effort', spec.reasoningEffort] : [],
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions',
    '--print-timeout', '120m', '--add-dir', spec.cwd, ...id ? ['--conversation', id] : ['--new-project']]
}
