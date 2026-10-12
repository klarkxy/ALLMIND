import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { AGENT_TOOLS } from '@lachesis/contracts/agent-tools'
import type { Project } from '@lachesis/contracts'
import type { DshAcpExecutor } from '@lachesis/plugin-runtime-dsh'
import { AgentTools } from '../src/agent.ts'
import { LachesisApplication } from '../src/application.ts'
import { AuthStore } from '../src/auth.ts'
import { createMcpHttpHandler, type McpActor, type McpHttpHandler } from '../src/mcp.ts'

const browser = { kind: 'browser' as const, id: 'test-operator', projectIds: null, permissions: null }

let root: string
let app: LachesisApplication
let adapter: McpHttpHandler
let server: Server
let url: URL
let agentToken: string
let projectId: string

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'lachesis-mcp-'))
  const dataRoot = join(root, 'data')
  const target = join(root, 'project')
  await mkdir(target)
  const runtime: DshAcpExecutor = {
    async start() { throw new Error('MCP tests must not start a worker') },
    async closeAll() {},
  }
  app = await LachesisApplication.open(dataRoot, runtime)
  const auth = new AuthStore(dataRoot)
  agentToken = readFileSync(join(dataRoot, 'agent-token'), 'utf8').trim()
  const tools = new AgentTools(app)
  adapter = createMcpHttpHandler({
    authenticate(req) {
      const actor = auth.authenticateToken(req)
      if (actor.kind === 'browser') throw new Error('browser actors cannot use MCP')
      return actor as McpActor
    },
    call: (name, input, actor) => tools.call(name, input, actor),
  })
  projectId = (await app.invoke('project.create', { name: 'Scoped', kind: 'files', rootPath: target },
    { actor: browser, idempotencyKey: null }) as Project).id
  server = createServer((req, res) => void adapter.handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test port')
  url = new URL(`http://127.0.0.1:${address.port}/mcp`)
})

after(async () => {
  await adapter.close()
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await app.close()
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

async function clientFor(token: string): Promise<Client> {
  const client = new Client({ name: 'lachesis-test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: { token: async () => token } }))
  return client
}

function resultData(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const first = result.content[0]
  assert.equal(first?.type, 'text')
  return JSON.parse(first.text) as Record<string, unknown>
}

test('MCP lists exactly the agent tools and calls them with the agent token', async () => {
  const client = await clientFor(agentToken)
  try {
    const listed = await client.listTools()
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), AGENT_TOOLS.map((tool) => tool.name).sort())
    const result = await client.callTool({ name: 'list_projects', arguments: {} })
    assert.notEqual(result.isError, true)
    const data = resultData(result).data as { items: Array<{ id: string }> }
    assert.deepEqual(data.items.map((item) => item.id), [projectId])
  } finally {
    await client.close()
  }
})

test('MCP rejects missing credentials and reports tool errors as isError', async () => {
  const denied = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(denied.status, 401)
  const client = await clientFor(agentToken)
  try {
    const result = await client.callTool({ name: 'check', arguments: { issueId: 'missing' } })
    assert.equal(result.isError, true)
    const error = resultData(result).error as { code: string; message: string }
    assert.equal(error.code, 'not_found')
    assert.ok(error.message.length > 0)
  } finally {
    await client.close()
  }
})
