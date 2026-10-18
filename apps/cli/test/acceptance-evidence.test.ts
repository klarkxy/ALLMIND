import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findSecretLeaks, redactEvidence } from '../../../scripts/agent-acceptance-evidence.mjs'

test('raw evidence detects a leaked structured approval even though the recorder would mask it', () => {
  const secret = 'test-only-"quoted"\\credential'
  const secrets = new Set([secret])
  const response = { context: { writeSummary: { preview: `payload ${secret}` } } }
  assert.deepEqual(findSecretLeaks(response, secrets), ['secret#1'])
  const recorded = redactEvidence(response, secrets)
  assert.deepEqual(findSecretLeaks(recorded, secrets), [])
  assert.equal(recorded.context.writeSummary.preview, 'payload [redacted]')
  assert.deepEqual(findSecretLeaks(JSON.stringify(response), secrets), ['secret#1'])
  const nested = { context: { writeSummary: { preview: JSON.stringify({ content: secret }) } } }
  assert.deepEqual(findSecretLeaks(nested, secrets), ['secret#1'])
  assert.deepEqual(findSecretLeaks(JSON.stringify(nested), secrets), ['secret#1'])
  assert.deepEqual(findSecretLeaks(redactEvidence(nested, secrets), secrets), [])
  assert.deepEqual(findSecretLeaks({ context: { writeSummary: { preview: '[redacted]' } } }, secrets), [])
})
