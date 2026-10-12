import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const family = process.env.CLI_FIXTURE_FAMILY ?? 'acp'
const behavior = process.env.CLI_FIXTURE_BEHAVIOR ?? 'success'
const key = process.env.CLI_FIXTURE_AGENT ?? 'kimi'
if (process.argv.includes('--list-models') || process.argv.includes('models')) {
  process.stdout.write('cursor-grok-4.6-high-fast - Cursor Grok 4.6 Fast\nclaude-4.6-opus-high-thinking - Claude Opus 4.6 1M Thinking\ncursor-grok-4.6-max-fast - Cursor Grok 4.6 Fast\n')
  process.exit(0)
}
const output = value => process.stdout.write(JSON.stringify(value) + '\n')
if (process.env.CLI_FIXTURE_CAPTURE) writeFileSync(process.env.CLI_FIXTURE_CAPTURE, JSON.stringify({ argv: process.argv.slice(2),
  env: { DSH_HOME: process.env.DSH_HOME, DSH_SUBPROCESS_CONTROL: process.env.DSH_SUBPROCESS_CONTROL, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    TEMP: process.env.TEMP, CLI_FIXTURE_SECRET: process.env.CLI_FIXTURE_SECRET } }))
if (family !== 'acp') {
  let text = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => { text += chunk })
  process.stdin.on('end', () => {
    if (behavior === 'hang') { setInterval(() => {}, 1000); return }
    if (behavior === 'malformed') { process.stdout.write('{bad}\n'); return }
    if (behavior === 'oversize') { process.stdout.write('x'.repeat(1024 * 1024 + 1)); return }
    if (behavior === 'truncated') { process.stdout.write('{"type":"turn.completed"}'); return }
    if (family === 'codex') {
      if (behavior !== 'no-id') output({ type: 'thread.started', thread_id: 'thread-1' })
      if (behavior === 'retry') output({ type: 'error', message: 'temporarily unavailable', will_retry: true })
      output({ type: 'item.completed', item: { type: 'agent_message', text } })
      if (behavior !== 'missing-result') output(behavior === 'error' ? { type: 'turn.failed', error: { message: 'auth failed' } } : { type: 'turn.completed', usage: {} })
    } else {
      if (behavior !== 'no-id') output({ event: 'init', init: { conversationId: 'conversation-1' } })
      output({ event: 'step_update', step_update: { text_delta: JSON.parse(text).message.content } })
      if (behavior !== 'missing-result') output({ event: 'result', result: { status: behavior === 'error' ? 'ERROR' : 'SUCCESS', response: 'done' } })
    }
    process.exitCode = behavior === 'nonzero' ? 7 : 0
  })
} else {
  if (behavior === 'early-exit') process.exit(7)
  if (behavior === 'ignore-eof') setInterval(() => {}, 1000)
  let model = 'default-model', effort = 'medium', mode = 'default', pending
  let fast = 'true', thinking = 'false', context = '200k'
  const options = () => [{ id: key === 'minimax' ? 'permissionMode' : 'mode', name: 'Mode', type: 'select', currentValue: mode,
    options: ['default', 'ask', 'accept-edits', 'yolo'].map(value => ({ value, name: value })) },
    { id: 'model', name: 'Model', type: 'select', currentValue: model, options: [
      ...['default-model', 'selected-model', 'provider\\selected-model', 'm:provider:selected-model:u', 'm:provider:a%2Fb:v:variant%2B1'].map(value => ({ value, name: value })),
      ...key === 'cursor' ? [{ value: 'grok-4.6', name: 'Cursor Grok 4.6' }, { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' }] : []] },
    { id: key === 'kimi' ? 'thinking' : key === 'zcode' ? 'thought' : key === 'minimax' ? 'thinkingEffort' : 'effort', name: 'Effort', type: 'select', category: 'thought_level', currentValue: effort,
      options: (model === 'default-model' ? ['low', 'medium'] : ['low', 'medium', 'high']).map(value => ({ value, name: value })) },
    ...key === 'cursor' ? [
      { id: 'fast', name: 'Fast', type: 'select', currentValue: fast, options: [{ value: 'false', name: 'Off' }, { value: 'true', name: 'Fast' }] },
      { id: 'thinking', name: 'Thinking', type: 'select', category: 'thought_level', currentValue: thinking, options: [{ value: 'false', name: 'Off' }, { value: 'true', name: 'Thinking' }] },
      { id: 'context', name: 'Context', type: 'select', currentValue: context, options: [{ value: '200k', name: '200K' }, { value: '1m', name: '1M' }] }] : []]
  const lines = createInterface({ input: process.stdin })
  lines.on('line', line => {
    const value = JSON.parse(line)
    if (value.id === 'permission-1' && value.result) {
      output({ jsonrpc: '2.0', id: pending, result: { stopReason: value.result.outcome.outcome === 'selected' && value.result.outcome.optionId === 'once' ? 'end_turn' : 'cancelled' } })
      return
    }
    const result = data => output({ jsonrpc: '2.0', id: value.id, result: data })
    const error = message => output({ jsonrpc: '2.0', id: value.id, error: { code: -32601, message } })
    if (behavior === 'startup-hang') return
    if (value.method === 'initialize') {
      if (key === 'cursor' && !value.params.clientCapabilities?._meta?.parameterizedModelPicker) { error('Cursor requires parameterizedModelPicker'); return }
      result({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] })
    }
    else if (value.method === 'session/new') {
      if (behavior === 'auth') { error('Authentication required'); return }
      result({ sessionId: 'session-1', configOptions: behavior === 'no-mode' ? options().filter(o => o.id !== 'mode') : options(), modes: null })
    }
    else if (value.method === 'session/set_config_option') {
      if (value.params.configId === 'model') model = value.params.value
      else if (['mode', 'permissionMode'].includes(value.params.configId)) mode = value.params.value
      else if (value.params.configId === 'fast') fast = value.params.value
      else if (value.params.configId === 'thinking' && key === 'cursor') thinking = value.params.value
      else if (value.params.configId === 'context') context = value.params.value
      else effort = value.params.value
      result({ configOptions: options() })
    }
    else if (value.method === 'session/setModel' || value.method === 'session/set_model') {
      if (key === 'grok' && behavior === 'grok-fallback' && value.params._meta?.reasoningEffort !== 'high') { error('Grok effort requires _meta'); return }
      if (value.method === 'session/setModel' && behavior === 'grok-fallback') { error('Method not found'); return }
      model = value.params.modelId
      result({})
    }
    else if (value.method === 'session/prompt') {
      if (behavior === 'hang') return
      output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: value.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value.params.prompt[0].text } } } })
      if (behavior === 'permission') {
        pending = value.id
        output({ jsonrpc: '2.0', id: 'permission-1', method: 'session/request_permission', params: { sessionId: 'session-1',
          toolCall: { toolCallId: 'tool-1', title: 'Write file', kind: 'edit', status: 'pending' }, options: [
            { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'once', name: 'Once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } })
      } else {
        result({ stopReason: 'end_turn' })
        if (behavior === 'natural-nonzero') setTimeout(() => process.exit(7), 0)
        if (['nonzero-descendant', 'one-descendant', 'zero-descendant'].includes(behavior)) {
          spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] })
          setTimeout(() => process.exit(behavior === 'one-descendant' ? 1 : behavior === 'zero-descendant' ? 0 : 7), 0)
        }
      }
    }
    else if (value.method === 'session/close') { result({}); process.exitCode = behavior === 'nonzero' ? 7 : 0 }
    else if (value.method === 'session/cancel') { /* Notification. */ }
    else if (value.id !== undefined) error('Method not found')
  })
}
