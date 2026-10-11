import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { createServer, get as httpGet } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Project } from '@lachesis/contracts'
import type { DshAcpExecutor } from '@lachesis/plugin-runtime-dsh'
import { LachesisApplication } from '../src/application.ts'
import { AuthStore } from '../src/auth.ts'
import { handleHttpApi } from '../src/http.ts'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))

test('the shipped composition and startup script do not mount Lachesis MCP', () => {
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
  assert.equal(base.dependencies['@lachesis/plugin-mcp'], undefined)
  assert.equal(server.dependencies['@lachesis/plugin-mcp'], undefined)
  assert.equal(root.scripts['mcp:stdio'], undefined)
  assert.equal(existsSync(join(repoRoot, 'packages/plugin-mcp')), false)
  assert.equal(existsSync(join(repoRoot, 'scripts/mcp-stdio.mjs')), false)
  const start = readFileSync(join(repoRoot, 'scripts/start.mjs'), 'utf8')
  assert.match(start, /\/api\/v1\/health/)
  assert.equal(start.includes('/mcp'), false)
  assert.equal(start.includes('plugin-mcp'), false)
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
  const server = createServer((req, res) => { void handleHttpApi(req, res, auth, app, () => {}) })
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
