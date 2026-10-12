import type { SessionConfigOption, NewSessionResponse } from '@agentclientprotocol/sdk'
import { methods, type AcpAgent } from '../acp.ts'
import type { RouteSelection, RunSpec } from '../types.ts'
import { cursorBase, cursorEffortOption, cursorParameters } from './cursor.ts'

type Choice = { value: string; name: string }
export function choices(option: SessionConfigOption | undefined): Choice[] {
  if (!option || option.type !== 'select') return []
  return option.options.flatMap(value => 'value' in value ? [value] : value.options)
}
function current(option: SessionConfigOption | undefined): string {
  return option?.type === 'select' ? option.currentValue : ''
}
function modelWire(agent: string, model: string, offered: string[]): string | undefined {
  if (offered.includes(model)) return model
  const candidates = offered.filter(value => {
    if (agent === 'zcode') return value === model.replace('/', '\\') || (!model.includes('/') && value.endsWith(`\\${model}`))
    if (agent === 'minimax') {
      const parsed = /^m:([^:]+):([^:]+):(?:u|v:(.+))$/.exec(value)
      if (!parsed) return false
      let slug: string
      try { slug = `${decodeURIComponent(parsed[1]!)}/${decodeURIComponent(parsed[2]!)}${parsed[3] ? '#' + decodeURIComponent(parsed[3]) : ''}` }
      catch { return false }
      return slug === model || (!model.includes('/') && slug.split('/')[1] === model)
    }
    return false
  })
  return candidates.length === 1 ? candidates[0] : undefined
}

/** Apply the model first: effort vocabularies are returned for the selected model. */
export async function selectRoute(agent: AcpAgent, key: string, spec: RunSpec, session: NewSessionResponse, signal: AbortSignal,
  cursorCatalog?: Map<string, string>): Promise<RouteSelection> {
  let options = session.configOptions ?? []
  const request = <T extends Parameters<AcpAgent['request']>[0]>(method: T, params: any): Promise<any> =>
    agent.request(method, params, { cancellationSignal: signal })
  const set = async (id: string, value: string): Promise<void> => {
    const offered = choices(options.find(o => o.id === id)).map(o => o.value)
    if (!offered.includes(value)) throw new Error(`${key} does not advertise ${id}=${value}`)
    const result = await request(methods.agent.session.setConfigOption, { sessionId: session.sessionId, configId: id, value })
    options = result.configOptions
    if (current(options.find(o => o.id === id)) !== value) throw new Error(`${key} did not confirm ${id}=${value}`)
  }
  // Force an ask-capable mode even for unattended Runs. Individual permissions
  // use allow_once below; no persistent allow or global bypass is selected.
  const modes = session.modes?.availableModes ?? []
  const configMode = options.find(o => o.id === (key === 'minimax' ? 'permissionMode' : 'mode'))
  const offeredModes = choices(configMode).map(o => o.value)
  const preferred = key === 'devin' ? ['default', 'accept-edits'] : key === 'opencode' ? ['default', 'ask', 'build'] : ['default', 'ask']
  if (configMode) {
    const target = preferred.find(v => offeredModes.includes(v))
    if (!target) throw new Error(`${key} does not advertise an approval mode`)
    await set(configMode.id, target)
  } else if (modes.length) {
    const target = preferred.find(v => modes.some(m => m.id === v))
    if (!target) throw new Error(`${key} does not advertise an approval mode`)
    await request(methods.agent.session.setMode, { sessionId: session.sessionId, modeId: target })
  } else if (['kimi', 'claude', 'devin', 'zcode', 'minimax'].includes(key)) {
    throw new Error(`${key} does not advertise approval-mode selection`)
  }
  const models = (session as NewSessionResponse & { models?: { currentModelId: string; availableModels: { modelId: string }[] } }).models
  let selected = current(options.find(o => o.id === 'model')) || models?.currentModelId || ''
  if (key === 'grok' && (spec.model || spec.reasoningEffort)) {
    if (!spec.model) throw new Error('Grok effort selection requires a model ID')
    const params = { sessionId: session.sessionId, modelId: spec.model, ...(spec.reasoningEffort ? { _meta: { reasoningEffort: spec.reasoningEffort } } : {}) }
    try { await agent.request('session/setModel', params, { cancellationSignal: signal }) }
    catch (error) {
      if (!/method.*not.*found|not supported|-32601/i.test(String(error))) throw error
      await agent.request('session/set_model', params, { cancellationSignal: signal })
    }
    selected = spec.model
  } else if (key === 'cursor' && spec.model) {
    const label = cursorCatalog?.get(spec.model) ?? choices(options.find(o => o.id === 'model')).find(o => o.value === spec.model)?.name
    if (!label) throw new Error(`Cursor does not advertise CLI model ${spec.model}`)
    const base = cursorBase(spec.model, label, options)
    await set('model', base.value)
    selected = base.value
    const targets = cursorParameters(spec.model, label, base, spec.reasoningEffort, options)
    for (const [id, value] of targets) await set(id, value)
  } else if (spec.model) {
    const model = options.find(o => o.id === 'model')
    const offered = choices(model).map(o => o.value)
    const wire = modelWire(key, spec.model, offered)
    if (wire) { await set('model', wire); selected = wire }
    else if (models?.availableModels.some(m => m.modelId === spec.model)) {
      await request('session/set_model', { sessionId: session.sessionId, modelId: spec.model })
      selected = spec.model
    } else throw new Error(`${key} does not advertise model ${spec.model}`)
  }
  let effort: string | undefined
  if (key !== 'grok') {
    const option = key === 'cursor' ? cursorEffortOption(options)
      : options.find(o => ['reasoning_effort', 'thinking', 'effort', 'thought', 'thinkingEffort'].includes(o.id))
    effort = current(option) || undefined
    if (spec.reasoningEffort) {
      if (!option) throw new Error(`${key} does not advertise reasoning effort for this model`)
      await set(option.id, spec.reasoningEffort)
      effort = spec.reasoningEffort
    }
  } else effort = spec.reasoningEffort
  const effortId = key === 'cursor' ? cursorEffortOption(options)?.id : undefined
  const normalized = options.map(o => (key === 'cursor' ? o.id === effortId : ['thinking', 'effort', 'thought', 'thinkingEffort'].includes(o.id))
    ? { ...o, id: 'reasoning_effort' } : o)
  return { provider: spec.provider, model: spec.model || selected, modelOptionValue: selected,
    reasoningEffort: effort, configOptions: normalized }
}
