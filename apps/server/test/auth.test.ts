import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuthError, AuthStore } from '../src/auth.js'

function request(
  method: string,
  headers: Record<string, string>,
  remoteAddress = '127.0.0.1',
): IncomingMessage {
  return { method, headers, socket: { remoteAddress } } as unknown as IncomingMessage
}

const LOCAL = { host: '127.0.0.1:47831' }

function code(error: unknown): string | undefined {
  return error instanceof AuthError ? error.code : undefined
}

test('the local operator is a loopback request without a bearer token', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lachesis-auth-'))
  try {
    const auth = new AuthStore(dir)

    const read = auth.authenticate(request('GET', LOCAL), 'issue.read')
    assert.equal(read.kind, 'browser')
    assert.equal(read.id, 'local-operator')

    const write = auth.authenticate(
      request('POST', { ...LOCAL, origin: 'http://127.0.0.1:47831' }),
      'issue.accept',
    )
    assert.equal(write.kind, 'browser')

    // A hostname browsers can rebind elsewhere is rejected even from loopback.
    assert.throws(
      () => auth.authenticate(request('GET', { host: 'evil.test' }), 'issue.read'),
      (error) => code(error) === 'invalid_host' && (error as AuthError).status === 403,
    )
    assert.throws(
      () => auth.authenticate(request('GET', { host: 'evil.test:47831' }), 'issue.read'),
      (error) => code(error) === 'invalid_host',
    )

    // Non-loopback peer addresses are never the operator.
    assert.throws(
      () => auth.authenticate(request('GET', LOCAL, '10.0.0.5'), 'issue.read'),
      (error) => code(error) === 'invalid_host',
    )

    // Writes need a matching Origin.
    assert.throws(
      () => auth.authenticate(request('POST', LOCAL), 'issue.accept'),
      (error) => code(error) === 'invalid_origin',
    )
    assert.throws(
      () => auth.authenticate(request('POST', { ...LOCAL, origin: 'http://evil.test' }), 'issue.accept'),
      (error) => code(error) === 'invalid_origin',
    )

    // Cross-site browser reads are rejected; same-origin is fine.
    assert.throws(
      () => auth.authenticate(request('GET', { ...LOCAL, 'sec-fetch-site': 'cross-site' }), 'issue.read'),
      (error) => code(error) === 'invalid_origin',
    )
    assert.throws(
      () => auth.authenticate(request('GET', { ...LOCAL, 'sec-fetch-site': 'same-site' }), 'issue.read'),
      (error) => code(error) === 'invalid_origin',
    )
    assert.equal(
      auth.authenticate(request('GET', { ...LOCAL, 'sec-fetch-site': 'same-origin' }), 'issue.read').kind,
      'browser',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bearer tokens stay scoped and are never upgraded to the operator', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lachesis-auth-'))
  try {
    const auth = new AuthStore(dir)
    const issued = auth.createToken(['project-a'], ['issue.read'])

    const external = () => request('GET', { authorization: `Bearer ${issued.token}` }, '10.0.0.5')
    assert.equal(auth.authenticate(external(), 'issue.read', 'project-a').id, issued.id)
    // A bearer request is never promoted to operator, even from a hostile host/peer.
    const hostile = () => request('GET', { authorization: `Bearer ${issued.token}`, host: 'evil.test' }, '10.0.0.5')
    assert.equal(auth.authenticate(hostile(), 'issue.read', 'project-a').kind, 'token')

    assert.throws(() => auth.authenticate(external(), 'issue.read', 'project-b'),
      (error) => code(error) === 'project_denied')
    assert.throws(() => auth.authenticate(external(), 'issue.accept', 'project-a'),
      (error) => code(error) === 'permission_denied')

    assert.throws(() => auth.authenticate(request('GET', { authorization: 'garbage' }), 'issue.read'),
      (error) => code(error) === 'authentication_required')
    assert.throws(() => auth.authenticate(request('GET', { authorization: 'Bearer nope' }), 'issue.read'),
      (error) => code(error) === 'invalid_token')

    assert.equal(auth.revokeToken(issued.id), true)
    assert.throws(() => auth.authenticate(external(), 'issue.read', 'project-a'),
      (error) => code(error) === 'invalid_token')

    const persisted = readFileSync(join(dir, 'auth.json'), 'utf8')
    assert.equal(persisted.includes(issued.token), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a version 1 auth file migrates to version 2 and keeps tokens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lachesis-auth-migrate-'))
  try {
    const token = { hash: 'ab'.repeat(32), id: 'tok1', projectIds: ['project-a'], permissions: ['issue.read'], createdAt: 1 }
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({
      version: 1,
      setupHash: 'cd'.repeat(32),
      sessions: [{ hash: 'ef'.repeat(32), csrf: 'x', expiresAt: Date.now() + 1000 }],
      tokens: [token],
    }))

    const auth = new AuthStore(dir)
    assert.deepEqual(auth.listTokens(), [{ id: 'tok1', projectIds: ['project-a'], permissions: ['issue.read'], createdAt: 1 }])
    const migrated = JSON.parse(readFileSync(join(dir, 'auth.json'), 'utf8')) as { version: number; tokens: unknown[] }
    assert.equal(migrated.version, 2)
    assert.equal(migrated.tokens.length, 1)
    assert.equal('setupHash' in migrated, false)
    assert.equal('sessions' in migrated, false)

    const reloaded = new AuthStore(dir)
    assert.equal(reloaded.listTokens().length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unknown auth data version still refuses to start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lachesis-auth-version-'))
  try {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ version: 9, tokens: [] }))
    assert.throws(() => new AuthStore(dir), /Unsupported Lachesis auth data version/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
