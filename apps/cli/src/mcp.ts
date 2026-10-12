import { createInterface } from 'node:readline'

/**
 * Raw JSON-RPC line forwarding to the service's Streamable HTTP endpoint, for
 * MCP hosts that only speak stdio. SSE bodies are unfolded back into one
 * JSON-RPC message per line, matching the json responseMode the server uses.
 */
export async function runMcpStdio(baseURL: string, token: string): Promise<void> {
  const endpoint = `${baseURL}/mcp`
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const pending = new Set<Promise<void>>()
  const forward = async (line: string) => {
    let request: { id?: unknown }
    try { request = JSON.parse(line) } catch { return }
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: line,
      })
      if (request.id === undefined) return
      const body = await response.text()
      if (response.ok && body.trim()) {
        if (response.headers.get('content-type')?.includes('text/event-stream')) {
          const messages = body.split(/\r?\n\r?\n/).map((frame) => frame.split(/\r?\n/)
            .filter((row) => row.startsWith('data:'))
            .map((row) => row.slice(5).trimStart()).join('\n')).filter(Boolean)
          if (messages.length === 0) throw new Error('MCP stream contained no response')
          for (const message of messages) process.stdout.write(`${message}\n`)
        } else {
          process.stdout.write(`${body.trim()}\n`)
        }
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
          error: { code: -32000, message: response.status === 401 || response.status === 403
            ? 'The Lachesis agent token was rejected' : `Lachesis HTTP ${response.status}` } }) + '\n')
      }
    } catch {
      if (request.id !== undefined) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
          error: { code: -32000, message: `Cannot reach the local Lachesis service at ${endpoint}` } }) + '\n')
      }
    }
  }
  for await (const line of lines) {
    const task = forward(line).finally(() => pending.delete(task))
    pending.add(task)
  }
  await Promise.allSettled(pending)
}
