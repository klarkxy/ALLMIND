import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { AGENT_TOOLS } from '@allmind/contracts/agent-tools'
import type { Issue, Profile, Project } from '@allmind/contracts'
import type { DshAcpExecutor } from '@allmind/plugin-runtime-dsh'
import { AgentTools } from '../src/agent.ts'
import { AllmindApplication } from '../src/application.ts'
import { AuthStore } from '../src/auth.ts'
import { createMcpHttpHandler, type McpActor, type McpHttpHandler } from '../src/mcp.ts'

const browser = { kind: 'browser' as const, id: 'test-operator', projectIds: null, permissions: null }

let root: string
let app: AllmindApplication
let adapter: McpHttpHandler
let server: Server
let url: URL
let agentToken: string
let projectId: string
let auth: AuthStore

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'allmind-mcp-'))
  const dataRoot = join(root, 'data')
  const target = join(root, 'project')
  await mkdir(target)
  const runtime: DshAcpExecutor = {
    async start() { throw new Error('MCP tests must not start a worker') },
    async closeAll() {},
  }
  app = await AllmindApplication.open(dataRoot, runtime)
  auth = new AuthStore(dataRoot)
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
  const client = new Client({ name: 'allmind-test', version: '1.0.0' })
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

test('MCP file review requires delivery.read while issue summaries remain readable', async () => {
  const invoke = (operation: string, input: Record<string, unknown>, key: string | null = null) =>
    app.invoke(operation, input, { actor: browser, idempotencyKey: key })
  const profile = await invoke('profile.create', { name: 'Fixture', avatarPresetId: 'default', providerRef: 'fake', modelId: 'fake' }) as Profile
  const issue = await invoke('issue.create', { projectId, title: 'File access', description: 'Synthetic delivery',
    acceptanceCriteria: [], dispatch: { mode: 'require', profileId: profile.id }, requesterRef: 'test' }, 'mcp-files') as Issue
  const worker = { kind: 'worker' as const, id: 'fixture' }
  const claim = app.domain.claimReadyIssue(worker, { profileId: profile.id })!
  app.domain.completeRun(worker, claim.run.id, claim.generation,
    { summary: 'Metadata', files: [], evidence: [], manifestSha256: 'a'.repeat(64) })
  const original = app.supervisor.workspace.reviewDeliveryFile
  let reads = 0
  app.supervisor.workspace.reviewDeliveryFile = async () => {
    reads++
    return { path: 'result.txt', kind: 'added', before: null, after: 'fixture bytes', binary: false, truncated: false, unavailableReason: null }
  }
  const denied = await clientFor(auth.createToken([projectId], ['issue.read']).token)
  const allowed = await clientFor(auth.createToken([projectId], ['issue.read', 'delivery.read']).token)
  try {
    assert.notEqual((await denied.callTool({ name: 'get_result', arguments: { issueId: issue.id } })).isError, true)
    for (const path of ['result.txt', '../result.txt']) {
      const result = await denied.callTool({ name: 'get_result', arguments: { issueId: issue.id, path } })
      assert.equal(result.isError, true)
      assert.equal((resultData(result).error as { code: string }).code, 'permission_denied')
    }
    assert.equal(reads, 0, 'denied callers never reach the artifact store')
    const result = await allowed.callTool({ name: 'get_result', arguments: { issueId: issue.id, path: 'result.txt' } })
    assert.notEqual(result.isError, true)
    assert.equal((resultData(result).data as { after: string }).after, 'fixture bytes')
    assert.equal(reads, 1)
  } finally {
    app.supervisor.workspace.reviewDeliveryFile = original
    await denied.close(); await allowed.close()
  }
})
