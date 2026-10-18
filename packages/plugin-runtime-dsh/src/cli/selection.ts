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

export interface ModelEntry {
  /** The profile-usable identifier an operator types into a Profile. */
  modelId: string
  /** The opaque value the CLI session understands. */
  wireValue: string
  name: string | null
  provider: string | null
  variant: string | null
  isCurrent: boolean
  source: 'config_option' | 'session_models'
}

/** Translate a CLI wire value into the profile-usable model id. */
export function profileModelId(agent: string, wireValue: string): string {
  if (agent === 'minimax') {
    const decoded = (value: string): string => { try { return decodeURIComponent(value) } catch { return value } }
    const parsed = /^m:([^:]+):([^:]+):(?:u|v:(.+))$/.exec(wireValue)
    if (parsed) {
      return `${decoded(parsed[1]!)}/${decoded(parsed[2]!)}${parsed[3] ? `#${decoded(parsed[3])}` : ''}`
    }
  }
  if (agent === 'zcode') return wireValue.replaceAll('\\', '/')
  return wireValue
}

function modelParts(modelId: string): { provider: string | null; model: string; variant: string | null } {
  const hash = modelId.indexOf('#')
  const base = hash < 0 ? modelId : modelId.slice(0, hash)
  const variant = hash < 0 ? null : modelId.slice(hash + 1)
  const slash = base.indexOf('/')
  return { provider: slash < 0 ? null : base.slice(0, slash), model: slash < 0 ? base : base.slice(slash + 1), variant }
}

export function modelCatalog(
  agent: string,
  configOptions: SessionConfigOption[],
  availableModels?: Array<{ modelId: string; name?: string; description?: string }>,
  currentModelId?: string,
): ModelEntry[] {
  const entries: ModelEntry[] = []
  const seen = new Set<string>()
  const entry = (wireValue: string, name: string | null, isCurrent: boolean, source: ModelEntry['source']): ModelEntry => {
    const modelId = profileModelId(agent, wireValue)
    const parts = modelParts(modelId)
    return { modelId, wireValue, name, provider: parts.provider, variant: parts.variant, isCurrent, source }
  }
  const option = configOptions.find(o => o.id === 'model')
  const currentWire = current(option)
  for (const choice of choices(option)) {
    if (seen.has(choice.value)) continue
    seen.add(choice.value)
    entries.push(entry(choice.value, choice.name || null, choice.value === currentWire || (!!currentModelId && choice.value === currentModelId), 'config_option'))
  }
  for (const model of availableModels ?? []) {
    if (seen.has(model.modelId)) continue
    seen.add(model.modelId)
    entries.push(entry(model.modelId, model.name ?? null, model.modelId === currentModelId, 'session_models'))
  }
  return entries
}

export interface ModelMatch {
  status: 'exact' | 'unique' | 'ambiguous' | 'none'
  match: ModelEntry | null
  candidates: ModelEntry[]
}

export function matchModel(agent: string, query: string, catalog: ModelEntry[]): ModelMatch {
  const normalized = agent === 'zcode' ? query.replaceAll('\\', '/') : query
  const exact = catalog.find(entry => entry.modelId === normalized || entry.wireValue === query || entry.wireValue === normalized)
  if (exact) return { status: 'exact', match: exact, candidates: [exact] }
  let candidates: ModelEntry[] = []
  if (!normalized.includes('/')) {
    candidates = catalog.filter(entry => modelParts(entry.modelId).model === normalized)
  } else if (!normalized.includes('#')) {
    candidates = catalog.filter(entry => {
      const parts = modelParts(entry.modelId)
      return parts.provider !== null && `${parts.provider}/${parts.model}` === normalized
    })
  }
  if (candidates.length === 1) return { status: 'unique', match: candidates[0]!, candidates }
  if (candidates.length > 1) return { status: 'ambiguous', match: null, candidates }
  const lowered = query.toLowerCase()
  const suggestions = catalog
    .filter(entry => entry.modelId.toLowerCase().includes(lowered) || entry.name?.toLowerCase().includes(lowered))
    .slice(0, 10)
  return { status: 'none', match: null, candidates: suggestions }
}

/**
 * The run/probe agreement point: a user-supplied model resolves to exactly one
 * wire value or it fails. Nothing is ever silently substituted.
 */
export function selectModelWire(key: string, model: string, catalog: ModelEntry[]): ModelEntry {
  const match = matchModel(key, model, catalog)
  if (match.status === 'ambiguous') {
    throw new Error(`${key} model ${model} matches several models: ${match.candidates.map(entry => entry.modelId).join(', ')}; choose one`)
  }
  if (match.status === 'none' || !match.match) {
    const hint = match.candidates.length ? `; similar models: ${match.candidates.slice(0, 5).map(entry => entry.modelId).join(', ')}` : ''
    throw new Error(`${key} does not advertise model ${model}${hint}`)
  }
  return match.match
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
  const models = (session as NewSessionResponse & { models?: { currentModelId: string;
    availableModels: { modelId: string; name?: string; description?: string }[] } }).models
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
    const catalog = modelCatalog(key, options, models?.availableModels, models?.currentModelId)
    const entry = selectModelWire(key, spec.model, catalog)
    if (entry.source === 'config_option') {
      await set('model', entry.wireValue)
      selected = entry.wireValue
    } else {
      await request('session/set_model', { sessionId: session.sessionId, modelId: entry.wireValue })
      selected = entry.wireValue
    }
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
    reasoningEffort: effort, configOptions: normalized,
    ...(models?.availableModels ? { availableModels: models.availableModels } : {}),
    ...(models?.currentModelId ? { currentModelId: models.currentModelId } : {}) }
}
