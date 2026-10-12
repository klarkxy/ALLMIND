import type { SessionConfigOption } from '@agentclientprotocol/sdk'

type Choice = { value: string; name: string }
function choices(option: SessionConfigOption): Choice[] {
  return option.type === 'select' ? option.options.flatMap(v => 'value' in v ? [v] : v.options) : []
}
const words = (value: string): string[] => value.toLowerCase().match(/[a-z0-9]+/g) ?? []
const prefix = (value: string[], start: string[]) => start.length > 0 && start.every((v, i) => value[i] === v)
const phrase = (value: string[], part: string[]) => part.length > 0 && value.some((_, i) => prefix(value.slice(i), part))
function withoutBase(value: string[], base: string): string[] {
  const remaining = [...value]
  for (const word of words(base)) {
    const index = remaining.indexOf(word)
    if (index >= 0) remaining.splice(index, 1)
  }
  return remaining
}

export function parseCursorModels(output: string): Map<string, string> {
  const models = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\S+) - (.+?)\s*$/.exec(line)
    if (match) models.set(match[1]!, match[2]!)
  }
  return models
}

/** Labels disambiguate reordered full CLI IDs from ACP's parameterized base model. */
export function cursorBase(model: string, label: string, options: SessionConfigOption[]): Choice {
  const offered = options.filter(o => o.id === 'model').flatMap(choices)
  const exact = offered.find(o => o.value === model)
  if (exact) return exact
  const matches = offered.filter(o => prefix(words(label), words(o.name))).sort((a, b) => words(b.name).length - words(a.name).length)
  if (!matches.length || (matches[1] && words(matches[0]!.name).length === words(matches[1].name).length)) {
    throw new Error(`Cursor model ${model} has no unambiguous advertised ACP base`)
  }
  return matches[0]!
}

export function cursorEffortOption(options: SessionConfigOption[]): SessionConfigOption | undefined {
  return options.find(o => {
    const offered = choices(o).map(c => c.value)
    return !(offered.length === 2 && offered.includes('true') && offered.includes('false'))
      && (o.category === 'thought_level' || ['effort', 'reasoning', 'reasoning_effort'].includes(o.id))
  })
}

export function cursorParameters(model: string, label: string, base: Choice, effort: string | undefined,
  options: SessionConfigOption[]): Map<string, string> {
  const labelWords = words(label), baseWords = words(base.name)
  const suffix = withoutBase(prefix(labelWords, baseWords) ? labelWords.slice(baseWords.length) : labelWords, base.value)
  const modelWords = withoutBase(words(model), base.value)
  const result = new Map<string, string>()
  for (const option of options) {
    if (['mode', 'model'].includes(option.id)) continue
    const values = choices(option)
    if (!values.length) continue
    const boolean = values.length === 2 && values.some(v => v.value === 'true') && values.some(v => v.value === 'false')
    const reasoning = !boolean && (option.category === 'thought_level' || ['effort', 'reasoning', 'reasoning_effort'].includes(option.id))
    const requestedLevel = modelWords.find(word => ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'off'].includes(word))
    if (!effort && reasoning && requestedLevel && !values.some(v => v.value === requestedLevel)) {
      throw new Error(`Cursor composite model requires unsupported ${option.id}=${requestedLevel}`)
    }
    if (effort && reasoning) {
      if (!values.some(v => v.value === effort)) throw new Error(`Cursor does not advertise ${option.id}=${effort}`)
      result.set(option.id, effort)
    } else if (boolean) {
      const enabled = phrase(modelWords, words(option.id)) || values.some(v => v.value === 'true'
        && (phrase(modelWords, words(v.name)) || phrase(suffix, words(v.name))))
      result.set(option.id, enabled ? 'true' : 'false')
    } else {
      const matches = values.filter(v => phrase(modelWords, words(v.value)) || phrase(suffix, words(v.name)))
        .sort((a, b) => Math.max(words(b.value).length, words(b.name).length) - Math.max(words(a.value).length, words(a.name).length))
      if (matches[0]) result.set(option.id, matches[0].value)
    }
  }
  if (effort && !cursorEffortOption(options)) throw new Error('Cursor does not advertise reasoning effort for this model')
  return result
}
