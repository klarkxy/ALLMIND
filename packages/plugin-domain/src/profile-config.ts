import { getHarness } from '@lachesis/contracts'
import { DEFAULT_HARNESS_ID } from './schema.ts'
import { DomainError, ErrorCode } from './errors.ts'

export interface ResolvedProfileConfig {
  harnessId: string
  configJson: string
  providerRef: string
  modelId: string
  reasoningEffort: string | null
}

export function parseHarnessObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw?.trim()) return null
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch { return null }
}

export function harnessText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function hasHarnessConfig(config: Record<string, unknown> | null): config is Record<string, unknown> {
  return config !== null && Object.keys(config).length > 0
}

export function harnessTextOrNull(value: unknown): string | null | undefined {
  return value === null ? null : harnessText(value)
}

function invalid(message: string): never { throw new DomainError(ErrorCode.invalidInput, message) }

export function resolveProfileConfig(
  input: { harnessId?: string; configJson?: string; providerRef?: string; modelId?: string; reasoningEffort?: string | null },
  current: ResolvedProfileConfig | null,
): ResolvedProfileConfig {
  const harnessId = (input.harnessId ?? current?.harnessId ?? DEFAULT_HARNESS_ID).trim()
  if (!harnessId) invalid('Profile harnessId is required')
  const raw = input.configJson ?? current?.configJson ?? null
  if (raw?.trim() && !parseHarnessObject(raw)) invalid('Profile configJson must be a JSON object')
  const config = parseHarnessObject(raw) ?? {}
  const harness = getHarness(harnessId)
  const dsh = harnessId === DEFAULT_HARNESS_ID || harnessId.startsWith('dsh')
  const cli = harness && harness.protocol !== 'dsh'
  if (dsh || cli) {
    const allowed = new Set(['providerRef', 'modelId', 'reasoningEffort', 'maxAccessMode', 'maxAttendance', 'boundaryMode', ...(cli ? ['command'] : [])])
    if (Object.keys(config).some((key) => !allowed.has(key))) invalid('Unknown or secret-bearing harness configuration field')
    for (const [key, values] of [
      ['maxAccessMode', ['read-only', 'workspace-write']],
      ['maxAttendance', ['manual', 'bounded-unattended']],
      ['boundaryMode', cli ? ['trusted-host'] : ['whole-range', 'native-tools']],
    ] as const) {
      if (config[key] !== undefined && (typeof config[key] !== 'string' || !values.includes(config[key] as never))) invalid(`Invalid Profile ${key}`)
    }
    for (const key of ['providerRef', 'modelId', 'reasoningEffort']) {
      if (config[key] !== undefined && config[key] !== null && typeof config[key] !== 'string') invalid(`Invalid Profile ${key}`)
    }
    if (cli && config.command !== undefined) {
      const command = config.command
      if (!Array.isArray(command) || !command.length || command.length > 32 || command.some((part) => typeof part !== 'string' || !part.trim() || part.length > 4096 || /[\r\n\0]/.test(part))) invalid('Command must be a nonempty argv array')
      if (command.some((part: string) => /(?:api[-_]?key|auth[-_]?token|password|secret|credential|Bearer\s|\b(?:sk|ds)-[A-Za-z0-9_-]{12})/i.test(part))) invalid('Credentials cannot be stored in a command')
    }
  }
  const supplied = (value: string | undefined): boolean => value !== undefined && (current !== null || value.trim().length > 0)
  const providerRef = cli ? harness.agent : supplied(input.providerRef) ? input.providerRef! : harnessText(config.providerRef) ?? current?.providerRef ?? ''
  const modelId = supplied(input.modelId) ? input.modelId! : harnessText(config.modelId) ?? current?.modelId ?? ''
  const reasoningEffort = input.reasoningEffort !== undefined && (current !== null || input.reasoningEffort !== null)
    ? input.reasoningEffort : config.reasoningEffort === null ? null : harnessText(config.reasoningEffort) ?? current?.reasoningEffort ?? null
  if (dsh && (!providerRef.trim() || !modelId.trim())) invalid('Profile configuration is incomplete')
  if (cli && harness.effortValues && reasoningEffort && !harness.effortValues.includes(reasoningEffort)) invalid('This executor does not support the requested reasoning effort')
  if (cli && harness.agent === 'devin' && reasoningEffort) invalid('Devin model identifiers include the effort; use the CLI default effort')
  const merged = dsh || cli ? { ...config, providerRef, modelId, reasoningEffort, ...(cli ? { boundaryMode: 'trusted-host' } : {}) } : config
  return { harnessId, configJson: JSON.stringify(merged), providerRef, modelId, reasoningEffort }
}
