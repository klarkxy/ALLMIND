import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { createServer, get as httpGet } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Project } from '@lachesis/contracts'
import { Context } from '@deepseek-ai/cordis'
import type { DshAcpExecutor } from '@lachesis/plugin-runtime-dsh'
import LachesisDomain from '@lachesis/plugin-domain/plugin'
import LachesisWorkspace from '@lachesis/plugin-workspace/plugin'
import LachesisHarnessDsh from '@lachesis/plugin-runtime-dsh/plugin'
import LachesisScheduler from '@lachesis/plugin-scheduler/plugin'
import { AgentTools } from '../src/agent.ts'
import { LachesisApplication } from '../src/application.ts'
import { AuthStore } from '../src/auth.ts'
import { handleHttpApi } from '../src/http.ts'
import LachesisServer from '../src/plugin.ts'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))

test('the shipped composition mounts Lachesis MCP inside the server plugin', () => {
  const patch = readFileSync(join(repoRoot, 'packages/base/cordis.patch.yml'), 'utf8')
  const names = [...patch.matchAll(/name: '([^']+)'/g)].map((match) => match[1])
  assert.deepEqual(names, [
    '@lachesis/plugin-domain',
    '@lachesis/plugin-workspace',
    '@lachesis/plugin-runtime-dsh',
    '@lachesis/plugin-scheduler',
    '@lachesis/server',
  ])
  const base = JSON.parse(readFileSync(join(repoRoot, 'packages/base/package.json'), 'utf8')) as { dependencies: Record<string, string> }
  const server = JSON.parse(readFileSync(join(repoRoot, 'apps/server/package.json'), 'utf8')) as { dependencies: Record<string, string> }
  const root = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  // MCP is not a separate plugin anymore; the server mounts it at /mcp itself.
  assert.equal(base.dependencies['@lachesis/plugin-mcp'], undefined)
  assert.equal(server.dependencies['@lachesis/plugin-mcp'], undefined)
  assert.equal(root.scripts['mcp:stdio'], undefined)
  assert.equal(existsSync(join(repoRoot, 'packages/plugin-mcp')), false)
  assert.equal(existsSync(join(repoRoot, 'scripts/mcp-stdio.mjs')), false)
  const plugin = readFileSync(join(repoRoot, 'apps/server/src/plugin.ts'), 'utf8')
  assert.match(plugin, /path: '\/mcp'/)
  const start = readFileSync(join(repoRoot, 'scripts/start.mjs'), 'utf8')
  assert.match(start, /\/api\/v1\/health/)
})

test('scoped bearer tokens use the HTTP API without a model request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lachesis-http-access-'))
  const target = join(root, 'project')
  await mkdir(target)
  const runtime: DshAcpExecutor = {
    async start() { throw new Error('isolated access test must not start a worker') },
    async closeAll() {},
  }
  const app = await LachesisApplication.open(join(root, 'data'), runtime)
  const operator = { kind: 'browser' as const, id: 'test-operator', projectIds: null, permissions: null }
  const auth = new AuthStore(join(root, 'data'))
  const server = createServer((req, res) => { void handleHttpApi(req, res, auth, app, new AgentTools(app), () => {}) })
  try {
    const project = await app.invoke('project.create', {
      name: 'Scoped', kind: 'files', rootPath: target,
    }, { actor: operator, idempotencyKey: null }) as Project
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('HTTP test server has no port')
    const call = async (path: string, token?: string, extra?: Record<string, string>) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
      })
      return { status: response.status, body: await response.json() as { data?: { items?: Array<{ id: string }> }; error?: { code: string } } }
    }

    // Requests without a bearer token on loopback are the local operator.
    const local = await call('/api/v1/projects')
    assert.equal(local.status, 200)
    assert.deepEqual(local.body.data?.items?.map((item) => item.id), [project.id])

    // A rebindable Host is rejected even over a loopback socket (fetch cannot
    // forge Host, so use a raw request here).
    const rebound = await new Promise<{ status: number; body: { error?: { code: string } } }>((resolve, reject) => {
      const req = httpGet({ host: '127.0.0.1', port: address.port, path: '/api/v1/projects', headers: { host: 'evil.test' } }, (res) => {
        let text = ''
        res.on('data', (chunk) => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }))
      })
      req.on('error', reject)
    })
    assert.equal(rebound.status, 403)
    assert.equal(rebound.body.error?.code, 'invalid_host')

    const allowed = auth.createToken([project.id], ['project.read', 'events.read'])
    const listed = await call('/api/v1/projects', allowed.token)
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.body.data?.items?.map((item) => item.id), [project.id])
    const events = await call(`/api/v1/events?projectId=${encodeURIComponent(project.id)}`, allowed.token)
    assert.equal(events.status, 200)
    assert.ok(Array.isArray(events.body.data?.items))

    const outsider = auth.createToken(['other-project'], ['project.read'])
    const denied = await call(`/api/v1/projects/${encodeURIComponent(project.id)}`, outsider.token)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.error?.code, 'project_denied')

    assert.equal(auth.revokeToken(allowed.id), true)
    const revoked = await call('/api/v1/projects', allowed.token)
    assert.equal(revoked.status, 401)
    assert.equal(revoked.body.error?.code, 'invalid_token')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await app.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('the agent token opens agent and read routes but not operator-only routes', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lachesis-agent-access-'))
  const dataRoot = join(root, 'data')
  const target = join(root, 'project')
  await mkdir(target)
  // The real plugin stack behind a capture web server, so the plugin's own
  // token-route guards and the /mcp mount are exercised too.
  const ctx = new Context()
  interface Captured { kind: 'exact' | 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }
  const registered: Captured[] = []
  try {
    ctx.provide('webServer', {
      register: (route: Captured) => { registered.push(route); return () => {} },
      registerFallback: () => () => {},
    })
    await ctx.plugin(LachesisHarnessDsh, {})
    const harness = ctx.get('lachesis.harness.dsh')
    assert.ok(harness)
    harness.override({
      async start() { throw new Error('access test must not start a worker') },
      async closeAll() {},
    })
    await ctx.plugin(LachesisDomain, { dataRoot })
    await ctx.plugin(LachesisWorkspace, { dataRoot })
    await ctx.plugin(LachesisScheduler, { dataRoot })
    await ctx.plugin(LachesisServer, { staticRoot: root })
    assert.ok(registered.some((route) => route.kind === 'exact' && route.path === '/mcp'))

    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      const route = registered.find((candidate) =>
        candidate.kind === 'exact' ? candidate.path === path : path.startsWith(candidate.path))
      if (route) return void route.handler(req, res)
      res.writeHead(404).end()
    })
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('HTTP test server has no port')
      const token = readFileSync(join(dataRoot, 'agent-token'), 'utf8').trim()
      assert.ok(token.length > 20)
      const call = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
        fetch(`http://127.0.0.1:${address.port}${path}`, { method: init.method ?? 'GET', headers: init.headers })

      const listed = await call('/api/v1/agent/list_projects', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } })
      assert.equal(listed.status, 200)
      assert.deepEqual(await listed.json() as { data: { items: unknown[] } }, { data: { items: [] } })

      // Non-GET loopback without a bearer or matching Origin is still rejected.
      const originless = await call('/api/v1/agent/list_projects', {
        method: 'POST', headers: { 'content-type': 'application/json' } })
      assert.equal(originless.status, 403)
      assert.equal((await originless.json() as { error: { code: string } }).error.code, 'invalid_origin')

      const projects = await call('/api/v1/projects', { headers: { authorization: `Bearer ${token}` } })
      assert.equal(projects.status, 200)

      const tokens = await call('/api/v1/tokens', { headers: { authorization: `Bearer ${token}` } })
      assert.equal(tokens.status, 403)
      assert.equal((await tokens.json() as { error: { code: string } }).error.code, 'permission_denied')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    await ctx.fiber.dispose().catch(() => {})
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
