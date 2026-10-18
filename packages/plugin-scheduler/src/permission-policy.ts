import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** What the runtime merged from tool_call notifications and the request. */
export interface PermissionRuleRequest {
  toolKind?: string
  title?: string
  locations?: string[]
  rawInput?: unknown
  /**
   * Complete JSON object reassembled from streamed tool_call content text
   * (e.g. Kimi Code's cumulative argument updates). Never set when the request
   * or an earlier tool_call already carried structured rawInput.
   */
  argumentsFromContent?: Record<string, unknown>
  /** Paths from ACP `diff` content entries of the latest tool_call update. */
  diffPaths?: string[]
}

export interface PermissionRuleContext {
  /** The run's workspace root; relative locations resolve against it. */
  workspaceRoot: string
  /** Roots the worker may write inside (workspace and the run's tmp dir). */
  writableRoots: string[]
  /** Extra read-only roots (references arrive with P3). */
  readRoots: string[]
  /** Paths a command must never name (project target, service data dir). */
  protectedRoots: string[]
  /**
   * Ticket scope, '/'-separated relative paths; a trailing '/' is a directory
   * prefix. An empty ownedPaths list means unrestricted.
   */
  ownedPaths?: string[]
  /** Ticket read-only scope in the same syntax; writes matching it are denied. */
  readOnlyPaths?: string[]
  attendance: 'manual' | 'bounded-unattended'
  /** A read-only ticket denies write tool requests regardless of roots. */
  readOnly: boolean
}

export interface PermissionTargetPath {
  raw: string
  /** 'locations' | 'rawInput.<key>' | 'rawInput.<key>[i]' | 'rawInput.<key>[i].<key>' | 'content.diff' | 'content.<key>' (same suffix grammar as rawInput) */
  source: string
  /** Canonical absolute path (nearest existing ancestor realpathed). */
  resolved: string
  /** '/'-separated path relative to the canonical workspace root; null outside. */
  relative: string | null
}

/** Structured view of what a permission request actually targets. */
export interface PermissionTarget {
  kind: string | undefined
  kindSource: 'client' | 'inferred' | 'unknown'
  paths: PermissionTargetPath[]
  status: 'resolved' | 'missing' | 'conflicting'
  reason: string | null
}

export interface PermissionRuleDecision {
  decision: 'allow' | 'deny' | 'escalate'
  reason: string
  target: PermissionTarget
}

/**
 * Commands the policy treats as egress/publishing attempts and never allows.
 * Shell text cannot be scoped statically, so a short word-bounded tripwire is
 * the guard rail; it is not a security boundary.
 */
const TRIPWIRE_PHRASES = [
  'git push', 'git remote', 'git credential', 'git config --global',
  'curl', 'wget',
  'Invoke-WebRequest', 'iwr', 'Invoke-RestMethod', 'irm', 'Start-BitsTransfer',
  'npm publish', 'pnpm publish', 'yarn publish',
  'gh', 'ssh', 'scp', 'docker push',
]

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const TRIPWIRE = new RegExp(
  `\\b(?:${TRIPWIRE_PHRASES.map((phrase) => phrase.split(' ').map(escapeRegex).join('\\s+')).join('|')})\\b`,
  'i',
)

const normalize = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path)

/** Equal or descendant, after case-normalization on Windows. */
function inside(candidate: string, root: string): boolean {
  const a = normalize(candidate)
  const b = normalize(root)
  return a === b || a.startsWith(b.endsWith(sep) ? b : `${b}${sep}`)
}

/** Equal-or-descendant containment; also used by the prepared-workspace guard. */
export function pathWithin(candidate: string, root: string): boolean {
  return inside(candidate, root)
}

/**
 * Canonical form for containment checks: realpath the nearest existing
 * ancestor and re-append the nonexistent tail, so writes to new files work and
 * junctions or symlinks inside the workspace that point outside are caught.
 */
async function canonicalPath(candidate: string, workspaceRoot: string): Promise<string> {
  const resolved = isAbsolute(candidate) ? resolve(candidate) : resolve(workspaceRoot, candidate)
  let probe = resolved
  const missing: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      return join(await realpath(probe), ...missing)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return resolved
      const parent = dirname(probe)
      if (parent === probe) return resolved
      missing.unshift(basename(probe))
      probe = parent
    }
  }
  return resolved
}

/** Top-level rawInput keys whose string value names a target path. */
const PATH_KEYS = [
  'path', 'file_path', 'filePath', 'file', 'filename',
  'target_file', 'targetFile', 'notebook_path', 'destination', 'new_path',
] as const
/** Top-level rawInput keys whose string arrays name target paths. */
const PATH_LIST_KEYS = ['paths', 'files'] as const
/** Top-level rawInput keys holding arrays of objects with PATH_KEYS members. */
const PATH_RECORD_LIST_KEYS = ['edits', 'changes'] as const
/** rawInput keys whose presence next to a path key means the request writes content. */
const CONTENT_KEYS = [
  'content', 'contents', 'new_string', 'newString', 'old_string', 'oldString',
  'new_str', 'old_str', 'edits', 'patch', 'diff', 'text',
] as const

function rawInputRecord(request: PermissionRuleRequest): Record<string, unknown> {
  return request.rawInput !== null && typeof request.rawInput === 'object' && !Array.isArray(request.rawInput)
    ? request.rawInput as Record<string, unknown>
    : {}
}

/**
 * The record to mine for content-like keys: structured rawInput when present,
 * otherwise the complete JSON object reassembled from streamed tool_call
 * content (the tracker only exposes it in that case).
 */
function argumentRecord(request: PermissionRuleRequest): Record<string, unknown> {
  const raw = rawInputRecord(request)
  return Object.keys(raw).length > 0 ? raw : (request.argumentsFromContent ?? {})
}

function recordPathEvidence(record: Record<string, unknown>, prefix: 'rawInput' | 'content'): { raw: string; source: string }[] {
  const entries: { raw: string; source: string }[] = []
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
  for (const key of PATH_KEYS) {
    if (text(record[key])) entries.push({ raw: record[key] as string, source: `${prefix}.${key}` })
  }
  for (const key of PATH_LIST_KEYS) {
    if (!Array.isArray(record[key])) continue
    ;(record[key] as unknown[]).forEach((value, index) => {
      if (text(value)) entries.push({ raw: value, source: `${prefix}.${key}[${index}]` })
    })
  }
  for (const key of PATH_RECORD_LIST_KEYS) {
    if (!Array.isArray(record[key])) continue
    ;(record[key] as unknown[]).forEach((value, index) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return
      const nested = value as Record<string, unknown>
      for (const pathKey of PATH_KEYS) {
        if (text(nested[pathKey])) entries.push({ raw: nested[pathKey] as string, source: `${prefix}.${key}[${index}].${pathKey}` })
      }
    })
  }
  return entries
}

/**
 * Merge `locations` and structured rawInput path evidence into one canonical
 * target. Title and other free text are never mined for paths. Relative
 * evidence resolves against the canonical workspace root.
 */
export async function normalizePermissionTarget(
  request: PermissionRuleRequest,
  workspaceRoot: string,
): Promise<PermissionTarget> {
  const canonicalRoot = await canonicalPath(workspaceRoot, workspaceRoot)
  const raw = rawInputRecord(request)
  const locationEvidence = (request.locations ?? [])
    .filter((location) => location.trim() !== '')
    .map((location) => ({ raw: location, source: 'locations' }))
  // Evidence order: locations → rawInput keys → ACP diff content paths →
  // argument JSON reassembled from streamed content text.
  const inputEvidence = [
    ...recordPathEvidence(raw, 'rawInput'),
    ...(request.diffPaths ?? [])
      .filter((path) => typeof path === 'string' && path.trim() !== '')
      .map((path) => ({ raw: path, source: 'content.diff' })),
    ...recordPathEvidence(request.argumentsFromContent ?? {}, 'content'),
  ]

  const paths: PermissionTargetPath[] = []
  for (const evidence of [...locationEvidence, ...inputEvidence]) {
    const resolved = await canonicalPath(evidence.raw, workspaceRoot)
    const rel = relative(canonicalRoot, resolved)
    const insideWorkspace = rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
    paths.push({
      raw: evidence.raw,
      source: evidence.source,
      resolved,
      relative: insideWorkspace ? (rel === '' ? '' : rel.split(sep).join('/')) : null,
    })
  }

  let status: PermissionTarget['status'] = paths.length === 0 ? 'missing' : 'resolved'
  let reason: string | null = null
  if (locationEvidence.length > 0 && inputEvidence.length > 0) {
    const locationSet = new Set(paths.slice(0, locationEvidence.length).map((path) => normalize(path.resolved)))
    const inputSet = new Set(paths.slice(locationEvidence.length).map((path) => normalize(path.resolved)))
    const same = locationSet.size === inputSet.size && [...locationSet].every((item) => inputSet.has(item))
    if (!same) {
      status = 'conflicting'
      reason = `locations and tool input name different paths: locations [${[...locationSet].join(', ')}] vs input [${[...inputSet].join(', ')}]`
    }
  }

  let kind = request.toolKind
  let kindSource: PermissionTarget['kindSource'] = kind === undefined ? 'unknown' : 'client'
  const hasContent = CONTENT_KEYS.some((key) => argumentRecord(request)[key] !== undefined)
  if ((kind === undefined || kind === 'other') && inputEvidence.length > 0 && hasContent) {
    kind = 'edit'
    kindSource = 'inferred'
  }
  return { kind, kindSource, paths, status, reason }
}

/** Where the surviving path evidence came from, for decision events. */
export function targetPathSource(target: PermissionTarget): 'locations' | 'rawInput' | 'content' | 'mixed' | 'none' {
  if (target.paths.length === 0) return 'none'
  const families = new Set(target.paths.map((path) =>
    path.source === 'locations' ? 'locations'
      : path.source.startsWith('rawInput') ? 'rawInput'
      : 'content' as const))
  if (families.size > 1) return 'mixed'
  const [only] = families
  return only === 'locations' ? 'locations' : only === 'rawInput' ? 'rawInput' : 'content'
}

/** Display form for a target path: workspace-relative when possible. */
export function targetPathLabel(path: PermissionTargetPath): string {
  return path.relative ?? path.resolved
}

/**
 * The content payload behind an inferred or declared write, for approval
 * context. Structured payloads (edit lists, patches) are previewed as JSON.
 */
export function permissionWriteSummary(request: PermissionRuleRequest): { bytes: number | null; preview: string | null } | null {
  const raw = argumentRecord(request)
  for (const key of CONTENT_KEYS) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value === 'string') return { bytes: Buffer.byteLength(value, 'utf8'), preview: value.slice(0, 400) }
    try {
      return { bytes: null, preview: JSON.stringify(value).slice(0, 400) }
    } catch {
      return { bytes: null, preview: null }
    }
  }
  return null
}

/** Ticket-scope matching: exact relative file, or a directory prefix ending '/'. */
export function scopeMatches(scope: string, relativePath: string): boolean {
  const candidate = process.platform === 'win32' ? relativePath.toLowerCase() : relativePath
  const entry = process.platform === 'win32' ? scope.toLowerCase() : scope
  return entry.endsWith('/') ? candidate.startsWith(entry) : candidate === entry
}

export function commandText(request: PermissionRuleRequest): string {
  const record = argumentRecord(request)
  if (Object.keys(record).length > 0) {
    if (typeof record.command === 'string') return record.command
    if (Array.isArray(record.command) && record.command.every((part) => typeof part === 'string')) {
      return record.command.join(' ')
    }
    for (const key of ['cmd', 'commandLine', 'script'] as const) {
      if (typeof record[key] === 'string') return record[key]
    }
  }
  return request.title ?? ''
}

/** Both separator spellings of resolve() and realpath() for each protected root. */
async function protectedForms(roots: string[]): Promise<string[]> {
  const forms = new Set<string>()
  for (const root of roots) {
    for (const form of [resolve(root), await realpath(root).catch(() => '')]) {
      if (form === '') continue
      forms.add(form)
      forms.add(form.replaceAll('\\', '/'))
    }
  }
  return [...forms]
}

/** Remove every occurrence of each root form from the command text. */
function stripForms(command: string, forms: string[]): string {
  let text = command
  for (const form of forms) {
    if (form === '') continue
    text = text.replaceAll(new RegExp(escapeRegex(form), process.platform === 'win32' ? 'gi' : 'g'), ' ')
  }
  return text
}

function mentionsProtectedPath(command: string, forms: string[]): string | undefined {
  const haystack = process.platform === 'win32' ? command.toLowerCase() : command
  return forms.find((form) => haystack.includes(process.platform === 'win32' ? form.toLowerCase() : form))
}

/**
 * Deterministic guard rails for worker permission requests. `escalate` means
 * the question goes to the main agent; under bounded-unattended the same
 * undecidable input is denied instead.
 */
export async function decidePermission(
  request: PermissionRuleRequest,
  ctx: PermissionRuleContext,
): Promise<PermissionRuleDecision> {
  const target = await normalizePermissionTarget(request, ctx.workspaceRoot)
  const finish = (decision: PermissionRuleDecision['decision'], reason: string): PermissionRuleDecision =>
    ({ decision, reason, target })
  const undecidable = (cause: string): PermissionRuleDecision => ctx.attendance === 'manual'
    ? finish('escalate', cause)
    : finish('deny', `${cause}; denied under bounded-unattended`)

  const kind = target.kind
  if (kind === 'fetch') return finish('deny', 'fetch is disabled for workers')
  if (kind === 'think' || kind === 'switch_mode') return finish('allow', `${kind} touches no files`)

  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    if (ctx.readOnly) return finish('deny', 'read-only ticket')
    if (target.status === 'conflicting') return undecidable(target.reason ?? 'conflicting path evidence')
    if (target.paths.length === 0) return undecidable(`${kind} without a path cannot be scoped`)
    for (const path of target.paths) {
      if (!ctx.writableRoots.some((root) => inside(path.resolved, root))) {
        return finish('deny', `write outside the workspace: ${path.raw}`)
      }
    }
    const owned = ctx.ownedPaths ?? []
    const readOnlyPaths = ctx.readOnlyPaths ?? []
    for (const path of target.paths) {
      // Only workspace-relative paths are scopeable; the run tmp root is not.
      if (path.relative === null) continue
      if (readOnlyPaths.some((scope) => scopeMatches(scope, path.relative!))) {
        return finish('deny', `write to a read-only path: ${path.relative}`)
      }
      if (owned.length > 0 && !owned.some((scope) => scopeMatches(scope, path.relative!))) {
        return undecidable(`write outside the ticket owned paths: ${path.relative}`)
      }
    }
    return finish('allow', owned.length > 0 ? 'write inside the workspace and owned paths' : 'write inside the workspace')
  }

  if (kind === 'read' || kind === 'search') {
    if (target.paths.length === 0) return finish('allow', 'read defaults to the workspace directory')
    const roots = [...ctx.writableRoots, ...ctx.readRoots]
    for (const path of target.paths) {
      if (!roots.some((root) => inside(path.resolved, root))) {
        return finish('deny', `read outside the workspace: ${path.raw}`)
      }
    }
    return finish('allow', 'read inside allowed roots')
  }

  if (kind === 'execute') {
    const command = commandText(request)
    const tripwire = TRIPWIRE.exec(command)
    if (tripwire !== null) return finish('deny', `command matches an egress rule: ${tripwire[0]}`)
    // Writable roots live inside the protected data root; remove their
    // spellings first so `cd <workspace>` never trips the protected scan.
    const writable = await protectedForms([ctx.workspaceRoot, ...ctx.writableRoots])
    const hit = mentionsProtectedPath(stripForms(command, writable), await protectedForms(ctx.protectedRoots))
    if (hit !== undefined) return finish('deny', `command names a protected path: ${hit}`)
    return finish('allow', 'command has no tripwire')
  }

  return undecidable(kind === undefined || kind === 'other' ? 'tool kind is not decidable' : `unknown tool kind: ${kind}`)
}
