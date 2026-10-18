#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENT_TOOLS } from '@allmind/contracts/agent-tools'
import { discover, DiscoveryError, loadToken } from './discovery.ts'
import { runMcpStdio } from './mcp.ts'
import { flagsOf, parseToolArgs, toolByName, UsageError, type AgentTool } from './parse.ts'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const kindLabel: Record<string, string> = {
  string: '<string>', number: '<number>', integer: '<integer>', boolean: '', array: '<string…>',
}

function printHelp(tool?: AgentTool): void {
  if (!tool) {
    process.stdout.write(`allmind <tool> [issueId] [--flags] [--input JSON | --input-file PATH|-]\n\n` +
      `Tools:\n${AGENT_TOOLS.map((entry) => `  ${entry.name.padEnd(Math.max(...AGENT_TOOLS.map((tool) => tool.name.length)) + 2)}${entry.description.split('. ')[0]!.replace(/\.$/, '')}.`).join('\n')}\n\n` +
      `Other commands: help, mcp\nUse 'allmind <tool> --help' for a tool's flags.\n`)
    return
  }
  const takesIssueId = flagsOf(tool).some((flag) => flag.prop === 'issueId')
  const lines = flagsOf(tool).map((flag) => {
    const generated = flag.prop === 'requestId'
    const notes = [generated ? 'generated if omitted' : flag.required ? 'required' : '',
      flag.defaultValue !== undefined ? `default: ${JSON.stringify(flag.defaultValue)}` : '']
      .filter(Boolean).join(', ')
    return `  ${(flag.flag + (kindLabel[flag.kind] ? ` ${kindLabel[flag.kind]}` : '')).padEnd(30)}${notes}`
  })
  process.stdout.write(`allmind ${tool.name}${takesIssueId ? ' [issueId]' : ''} [--flags] [--input JSON | --input-file PATH|-]\n\n` +
    `${tool.description}\n\nFlags:\n${lines.length ? lines.join('\n') : '  (none)'}\n` +
    `  --input JSON | --input-file PATH|-  merge a JSON object before flags\n`)
}

function fail(exitCode: number, message: string): number {
  process.stderr.write(`${message}\n`)
  return exitCode
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv
  if (!command || command === '--help' || command === '-h') {
    printHelp()
    return 0
  }
  if (command === 'help') {
    if (!args[0]) {
      printHelp()
      return 0
    }
    const tool = toolByName(args[0])
    if (!tool) return fail(2, `Unknown tool '${args[0]}'. Run 'allmind help' to list tools.`)
    printHelp(tool)
    return 0
  }
  const env = process.env
  const { baseURL, dataDir } = discover(env, repoRoot)
  if (command === 'mcp') {
    let token: string
    try {
      token = loadToken(env, dataDir)
    } catch (error) {
      if (error instanceof DiscoveryError) return fail(3, error.message)
      throw error
    }
    await runMcpStdio(baseURL, token)
    return 0
  }
  const tool = toolByName(command)
  if (!tool) return fail(2, `Unknown tool '${command}'. Run 'allmind help' to list tools.`)
  if (args.includes('--help') || args.includes('-h')) {
    printHelp(tool)
    return 0
  }
  let input: Record<string, unknown>
  try {
    input = parseToolArgs(tool, args)
  } catch (error) {
    if (error instanceof UsageError) return fail(2, `${error.message}\nRun 'allmind ${tool.name} --help' for usage.`)
    throw error
  }
  // Emit the key before sending so even a lost response can be retried safely.
  const generatedRequestId = flagsOf(tool).some((flag) => flag.prop === 'requestId') && input.requestId === undefined ? randomUUID() : null
  if (generatedRequestId) input.requestId = generatedRequestId
  if (generatedRequestId) process.stderr.write(`${JSON.stringify({ requestId: generatedRequestId })}\n`)
  let token: string
  try {
    token = loadToken(env, dataDir)
  } catch (error) {
    if (error instanceof DiscoveryError) return fail(3, error.message)
    throw error
  }
  let response: Response
  try {
    response = await fetch(`${baseURL}/api/v1/agent/${tool.name}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
  } catch {
    return fail(3, `Cannot reach the ALLMIND service at ${baseURL}. Is it running? Start it with pnpm start.`)
  }
  const body = await response.json().catch(() => null) as { data?: unknown; error?: { code?: string; message?: string } } | null
  if (!response.ok) {
    const error = body?.error ?? { code: `http_${response.status}`, message: `ALLMIND HTTP ${response.status}` }
    process.stderr.write(`${JSON.stringify({ error: { code: error.code ?? 'http_error', message: error.message ?? 'Request failed' } })}\n`)
    return 1
  }
  const data = generatedRequestId && body?.data && typeof body.data === 'object'
    ? { requestId: generatedRequestId, ...body.data }
    : body?.data
  process.stdout.write(`${JSON.stringify(data ?? null, null, 2)}\n`)
  return 0
}

process.exitCode = await main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  return 2
})
