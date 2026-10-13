import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuthStore } from '../src/auth.ts'

test('worker credentials are read-only, project-scoped, revocable and never persisted', () => {
  const root = mkdtempSync(join(tmpdir(), 'lachesis-worker-auth-'))
  try {
    const auth = new AuthStore(root)
    const access = auth.createWorkerToken('project-a', 'run-1')
    const request = { headers: { authorization: `Bearer ${access.token}` } } as IncomingMessage
    assert.deepEqual(auth.authenticate(request, 'issue.read', 'project-a').projectIds, ['project-a'])
    for (const permission of ['issue.create', 'issue.comment', 'issue.accept', 'issue.rework', 'token.manage', 'scheduler.write']) {
      assert.throws(() => auth.authenticate(request, permission, 'project-a'), /cannot perform/)
    }
    assert.throws(() => auth.authenticate(request, 'issue.read', 'project-b'), /cannot access/)
    assert.deepEqual(auth.listTokens(), [])
    assert.ok(!readFileSync(join(root, 'auth.json'), 'utf8').includes('run-1'))
    assert.throws(() => new AuthStore(root).authenticate(request, 'issue.read', 'project-a'), /invalid/)
    access.revoke()
    assert.throws(() => auth.authenticate(request, 'issue.read', 'project-a'), /invalid/)
    const another = auth.createWorkerToken('project-a', 'run-2')
    auth.revokeWorkerTokens()
    assert.throws(() => auth.authenticate({ headers: { authorization: `Bearer ${another.token}` } } as IncomingMessage, 'issue.read'), /invalid/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
