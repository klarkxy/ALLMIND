import { readFileSync } from 'node:fs'
import * as z from 'zod'
import { AGENT_TOOLS } from '@lachesis/contracts/agent-tools'

export type AgentTool = (typeof AGENT_TOOLS)[number]

/** Anything with a zod input schema can be parsed; tests supply their own. */
export interface ToolLike {
  name: string
  input: z.ZodType
}

/** A malformed command line; exit code 2. */
export class UsageError extends Error {}

/** Kebab or snake names both name the same tool. */
export function toolByName(name: string): AgentTool | undefined {
  const normalized = name.replaceAll('-', '_')
  return AGENT_TOOLS.find((tool) => tool.name === normalized)
}

export interface FlagSpec {
  flag: string
  prop: string
  kind: 'string' | 'number' | 'integer' | 'boolean' | 'array'
  required: boolean
  defaultValue: unknown
}

interface JsonProperty {
  type?: string
  enum?: unknown[]
  items?: { type?: string }
  default?: unknown
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)

/** Flags derived from the tool input's JSON schema: camelCase prop → --kebab-case. */
export function flagsOf(tool: ToolLike): FlagSpec[] {
  const schema = z.toJSONSchema(tool.input) as {
    properties?: Record<string, JsonProperty>
    required?: string[]
  }
  const required = new Set(schema.required ?? [])
  const flags: FlagSpec[] = []
  for (const [prop, def] of Object.entries(schema.properties ?? {})) {
    let kind: FlagSpec['kind'] | null = null
    if (def.type === 'string') kind = 'string'
    else if (def.type === 'integer') kind = 'integer'
    else if (def.type === 'number') kind = 'number'
    else if (def.type === 'boolean') kind = 'boolean'
    else if (def.type === 'array' && def.items?.type === 'string') kind = 'array'
    if (kind !== null) {
      flags.push({ flag: `--${kebab(prop)}`, prop, kind,
        required: required.has(prop) && def.default === undefined, defaultValue: def.default })
    }
    // Complex inputs (objects like answers) are only accepted via --input.
  }
  return flags
}

function readJsonInput(source: string, fromFile: boolean): Record<string, unknown> {
  let text: string
  try {
    text = fromFile ? (source === '-' ? readFileSync(0, 'utf8') : readFileSync(source, 'utf8')) : source
  } catch {
    throw new UsageError(`Cannot read --input-file ${source}`)
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new UsageError(fromFile ? `${source} is not valid JSON` : '--input is not valid JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UsageError('--input must be a JSON object')
  }
  return value as Record<string, unknown>
}

function flagValue(flag: FlagSpec, inline: string | undefined, args: string[], index: number): { value: unknown; consumed: number } {
  if (flag.kind === 'boolean') {
    if (inline === undefined) return { value: true, consumed: 0 }
    if (inline === 'true') return { value: true, consumed: 0 }
    if (inline === 'false') return { value: false, consumed: 0 }
    throw new UsageError(`${flag.flag} is a boolean flag; use it bare or with =true/=false`)
  }
  const raw = inline ?? args[index + 1]
  if (raw === undefined) throw new UsageError(`${flag.flag} needs a value`)
  if (flag.kind === 'string' || flag.kind === 'array') return { value: raw, consumed: inline === undefined ? 1 : 0 }
  const value = Number(raw)
  if (!Number.isFinite(value) || (flag.kind === 'integer' && !Number.isInteger(value))) {
    throw new UsageError(`${flag.flag} needs a${flag.kind === 'integer' ? 'n integer' : ' number'}, got '${raw}'`)
  }
  return { value, consumed: inline === undefined ? 1 : 0 }
}

/**
 * Merge order: --input / --input-file JSON first, then --flags override it,
 * then a positional argument fills issueId for tools that take one.
 */
export function parseToolArgs(tool: ToolLike, args: string[]): Record<string, unknown> {
  const flags = flagsOf(tool)
  const byFlag = new Map(flags.map((flag) => [flag.flag, flag]))
  const schemaProps = (z.toJSONSchema(tool.input) as { properties?: Record<string, JsonProperty> }).properties ?? {}
  const hasIssueId = 'issueId' in schemaProps
  let input: Record<string, unknown> = {}
  const flagInput: Record<string, unknown> = {}
  const positionals: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--input') {
      const json = args[i + 1]
      if (json === undefined) throw new UsageError('--input needs a JSON object')
      input = { ...input, ...readJsonInput(json, false) }
      i += 1
      continue
    }
    if (arg === '--input-file') {
      const file = args[i + 1]
      if (file === undefined) throw new UsageError('--input-file needs a path or -')
      input = { ...input, ...readJsonInput(file, true) }
      i += 1
      continue
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq === -1 ? arg : arg.slice(0, eq)
      const inline = eq === -1 ? undefined : arg.slice(eq + 1)
      const flag = byFlag.get(name)
      if (!flag) {
        const known = ['--input', '--input-file', '--help', ...flags.map((spec) => spec.flag)].join(', ')
        throw new UsageError(`Unknown flag ${name}. Available: ${known}`)
      }
      const { value, consumed } = flagValue(flag, inline, args, i)
      i += consumed
      if (flag.kind === 'array') {
        flagInput[flag.prop] = [...(flagInput[flag.prop] as string[] | undefined ?? []), value]
      } else {
        flagInput[flag.prop] = value
      }
      continue
    }
    positionals.push(arg)
  }
  const merged = { ...input, ...flagInput }
  if (positionals.length > 0) {
    if (!hasIssueId) throw new UsageError(`${tool.name} takes no positional arguments`)
    if (positionals.length > 1) throw new UsageError(`${tool.name} takes at most one positional issueId`)
    merged.issueId = positionals[0]
  }
  return merged
}
