import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

/** What the runtime merged from tool_call notifications and the request. */
export interface PermissionRuleRequest {
  toolKind?: string
  title?: string
  locations?: string[]
  rawInput?: unknown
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
  attendance: 'manual' | 'bounded-unattended'
  /** A read-only ticket denies write tool requests regardless of roots. */
  readOnly: boolean
}

export interface PermissionRuleDecision {
  decision: 'allow' | 'deny' | 'escalate'
  reason: string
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

async function insideRoots(candidate: string, workspaceRoot: string, roots: string[]): Promise<boolean> {
  const canonical = await canonicalPath(candidate, workspaceRoot)
  return roots.some((root) => inside(canonical, root))
}

function commandText(request: PermissionRuleRequest): string {
  const input = request.rawInput
  if (input !== null && typeof input === 'object') {
    const record = input as Record<string, unknown>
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
  const undecidable = (cause: string): PermissionRuleDecision => ctx.attendance === 'manual'
    ? { decision: 'escalate', reason: cause }
    : { decision: 'deny', reason: `${cause}; denied under bounded-unattended` }

  const kind = request.toolKind
  if (kind === 'fetch') return { decision: 'deny', reason: 'fetch is disabled for workers' }
  if (kind === 'think' || kind === 'switch_mode') return { decision: 'allow', reason: `${kind} touches no files` }

  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    if (ctx.readOnly) return { decision: 'deny', reason: 'read-only ticket' }
    const locations = request.locations ?? []
    if (locations.length === 0) return undecidable(`${kind} without locations cannot be scoped`)
    for (const location of locations) {
      if (!await insideRoots(location, ctx.workspaceRoot, ctx.writableRoots)) {
        return { decision: 'deny', reason: `write outside the workspace: ${location}` }
      }
    }
    return { decision: 'allow', reason: 'write inside the workspace' }
  }

  if (kind === 'read' || kind === 'search') {
    const locations = request.locations ?? []
    if (locations.length === 0) return { decision: 'allow', reason: 'read defaults to the workspace directory' }
    const roots = [...ctx.writableRoots, ...ctx.readRoots]
    for (const location of locations) {
      if (!await insideRoots(location, ctx.workspaceRoot, roots)) {
        return { decision: 'deny', reason: `read outside the workspace: ${location}` }
      }
    }
    return { decision: 'allow', reason: 'read inside allowed roots' }
  }

  if (kind === 'execute') {
    const command = commandText(request)
    const tripwire = TRIPWIRE.exec(command)
    if (tripwire !== null) return { decision: 'deny', reason: `command matches an egress rule: ${tripwire[0]}` }
    // Writable roots live inside the protected data root; remove their
    // spellings first so `cd <workspace>` never trips the protected scan.
    const writable = await protectedForms([ctx.workspaceRoot, ...ctx.writableRoots])
    const hit = mentionsProtectedPath(stripForms(command, writable), await protectedForms(ctx.protectedRoots))
    if (hit !== undefined) return { decision: 'deny', reason: `command names a protected path: ${hit}` }
    return { decision: 'allow', reason: 'command has no tripwire' }
  }

  return undecidable(kind === undefined || kind === 'other' ? 'tool kind is not decidable' : `unknown tool kind: ${kind}`)
}
