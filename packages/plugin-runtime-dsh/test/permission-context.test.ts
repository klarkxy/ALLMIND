import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { ToolCallTracker } from '../src/tool-calls.ts'
import { stripWorkerCredentialEnv } from '../src/worker-env.ts'
import { fixtureCommand, makeWorkspace, sinkEvents, withExecutor } from './helpers.ts'

test('tool call tracker remembers the latest non-null context per toolCallId', () => {
  const tracker = new ToolCallTracker()
  tracker.observe({ sessionUpdate: 'agent_message_chunk', toolCallId: 'x' })
  tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 'a', kind: 'read', title: 'Read a.ts', locations: [{ path: '/p/a.ts' }], rawInput: { path: 'a.ts' } })
  tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'a', title: 'Read a.ts (done)', locations: null, kind: null })
  assert.deepEqual(tracker.merge({ toolCallId: 'a' }), {
    kind: 'read', title: 'Read a.ts (done)', locations: ['/p/a.ts'], rawInput: { path: 'a.ts' },
  })
  // Request fields win over remembered ones.
  assert.deepEqual(tracker.merge({ toolCallId: 'a', kind: 'edit', title: 'Write a.ts' }), {
    kind: 'edit', title: 'Write a.ts', locations: ['/p/a.ts'], rawInput: { path: 'a.ts' },
  })
  assert.deepEqual(tracker.merge({ toolCallId: 'never-seen' }), {})
  // A later tool_call replaces remembered locations wholesale.
  tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'a', locations: [{ path: '/p/b.ts' }] })
  assert.deepEqual(tracker.merge({ toolCallId: 'a' }).locations, ['/p/b.ts'])
  // An explicit empty locations list on the request falls back to remembered.
  assert.deepEqual(tracker.merge({ toolCallId: 'a', locations: [] }).locations, ['/p/b.ts'])
  // A request with non-empty locations wins over remembered ones.
  assert.deepEqual(tracker.merge({ toolCallId: 'a', locations: [{ path: '/p/c.ts' }] }).locations, ['/p/c.ts'])
})

test('kimi-style cumulative content updates expose a complete argument object', () => {
  const tracker = new ToolCallTracker()
  // Kimi Code: tool_call with an empty text block, then tool_call_update
  // notifications whose text is the cumulative argument JSON.
  tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 'k', kind: 'edit', title: 'Write',
    content: [{ type: 'content', content: { type: 'text', text: '' } }] })
  for (const text of ['{"path": "', '{"path": "deliver',
    '{"path": "deliverable/scope-ok.txt", "content": "ok"}']) {
    tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'k',
      content: [{ type: 'content', content: { type: 'text', text } }] })
  }
  const merged = tracker.merge({ toolCallId: 'k' })
  assert.equal(merged.kind, 'edit')
  assert.equal(merged.rawInput, undefined, 'streamed content must not overwrite rawInput')
  assert.deepEqual(merged.argumentsFromContent, { path: 'deliverable/scope-ok.txt', content: 'ok' })
  // The latest update replaces earlier content, so only the complete tail parses.
  tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'k',
    content: [{ type: 'content', content: { type: 'text', text: '{"path": "truncated' } }] })
  assert.equal(tracker.merge({ toolCallId: 'k' }).argumentsFromContent, undefined)
})

test('partial JSON and non-object text never become argumentsFromContent', () => {
  const tracker = new ToolCallTracker()
  tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'p',
    content: [{ type: 'content', content: { type: 'text', text: '{"path": "deliverable/x.txt"' } }] })
  assert.equal(tracker.merge({ toolCallId: 'p' }).argumentsFromContent, undefined)
  tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'p',
    content: [{ type: 'content', content: { type: 'text', text: '["an array"]' } }] })
  assert.equal(tracker.merge({ toolCallId: 'p' }).argumentsFromContent, undefined)
  tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'p',
    content: [{ type: 'content', content: { type: 'text', text: 'writing the file at path=x' } }] })
  assert.equal(tracker.merge({ toolCallId: 'p' }).argumentsFromContent, undefined)
})

test('diff content entries expose diffPaths and structured rawInput suppresses content mining', () => {
  const tracker = new ToolCallTracker()
  tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'd', content: [
    { type: 'diff', path: 'src/a.ts', oldText: 'x', newText: 'y' },
    { type: 'diff', path: 'src/b.ts', newText: 'z' },
    { type: 'diff', path: '' },
    { type: 'content', content: { type: 'text', text: '{"path": "src/c.ts"}' } },
  ] })
  const merged = tracker.merge({ toolCallId: 'd' })
  assert.deepEqual(merged.diffPaths, ['src/a.ts', 'src/b.ts'])
  assert.deepEqual(merged.argumentsFromContent, { path: 'src/c.ts' })
  // Once rawInput exists, content-derived evidence is not consulted at all.
  tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'd', rawInput: { path: 'raw.ts' } })
  const withRaw = tracker.merge({ toolCallId: 'd' })
  assert.deepEqual(withRaw.rawInput, { path: 'raw.ts' })
  assert.equal(withRaw.argumentsFromContent, undefined)
  assert.equal(withRaw.diffPaths, undefined)
})

test('a tool_call notification supplies the permission event context the request omits', { timeout: 20_000 }, async (t) => {
  const workspace = await makeWorkspace('allmind-perm-ctx-')
  t.after(workspace.cleanup)
  await withExecutor(async (executor) => {
    const handle = await executor.start({
      cwd: workspace.cwd, dshHome: workspace.dshHome, provider: 'mock-a', model: 'model-a', command: fixtureCommand(),
    })
    const events = sinkEvents(handle)
    const pending = handle.send('PERMISSION_CONTEXT')
    const permission = await events.waitFor((event) => event.type === 'permission')
    assert.equal(permission.type, 'permission')
    assert.equal(permission.toolCallId, 'fixture-tool-ctx')
    assert.equal(permission.toolKind, 'edit')
    assert.equal(permission.title, 'Write src/index.ts')
    assert.deepEqual(permission.locations, [join(workspace.cwd, 'src', 'index.ts')])
    assert.deepEqual(permission.rawInput, { path: 'src/index.ts', content: 'fixture' })
    await handle.answerPermission(permission.requestId, { optionId: 'allow-once' })
    const receipt = await pending
    assert.equal(receipt.stopReason, 'end_turn')
    await handle.close()
  })
})

test('worker env strips publishing and cloud credentials but keeps model keys', () => {
  const env: NodeJS.ProcessEnv = {
    GITHUB_TOKEN: 'gh-secret',
    GH_TOKEN: 'gh-secret',
    NPM_TOKEN: 'npm-secret',
    AWS_ACCESS_KEY_ID: 'aws-secret',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    OPENAI_API_KEY: 'model-secret',
    ANTHROPIC_API_KEY: 'model-secret',
    OCG_GATEWAY_KEY: 'model-secret',
    DEEPSEEK_API_KEY: 'model-secret',
    PATH: '/usr/bin',
  }
  const stripped = stripWorkerCredentialEnv(env, {})
  for (const name of ['GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN', 'AWS_ACCESS_KEY_ID', 'SSH_AUTH_SOCK']) {
    assert.equal(stripped[name], undefined, `${name} should be tombstoned`)
  }
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OCG_GATEWAY_KEY', 'DEEPSEEK_API_KEY', 'PATH']) {
    assert.equal(stripped[name], env[name], `${name} must survive`)
  }
  assert.equal(stripped.GIT_TERMINAL_PROMPT, '0')
  assert.equal(stripped.GCM_INTERACTIVE, 'never')
  assert.equal(stripped.GIT_ASKPASS, '')
  assert.equal(stripped.SSH_ASKPASS, '')
  assert.equal(stripped.GIT_CONFIG_COUNT, '1')
  assert.equal(stripped.GIT_CONFIG_KEY_0, 'credential.helper')
  assert.equal(stripped.GIT_CONFIG_VALUE_0, '')
})

test('worker env appends the credential-helper reset after inherited GIT_CONFIG entries', () => {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '/work',
  }
  const stripped = stripWorkerCredentialEnv(env, {})
  assert.equal(stripped.GIT_CONFIG_COUNT, '2')
  assert.equal(stripped.GIT_CONFIG_KEY_0, 'safe.directory')
  assert.equal(stripped.GIT_CONFIG_VALUE_0, '/work')
  assert.equal(stripped.GIT_CONFIG_KEY_1, 'credential.helper')
  assert.equal(stripped.GIT_CONFIG_VALUE_1, '')
  // Inherited ambient entries count too when env does not override them.
  const second = stripWorkerCredentialEnv({ PATH: '/usr/bin' }, { GIT_CONFIG_COUNT: '3' })
  assert.equal(second.GIT_CONFIG_COUNT, '4')
  assert.equal(second.GIT_CONFIG_KEY_3, 'credential.helper')
})
