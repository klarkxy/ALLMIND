/**
 * Many agents emit `tool_call` / `tool_call_update` session notifications first
 * and then send a permission request that carries only `toolCallId`. The
 * tracker remembers the latest non-null context per toolCallId so a permission
 * decision can see the same kind, locations and rawInput the notification had.
 * Request fields always win over remembered ones.
 */
export interface ToolCallContext {
  kind?: string
  title?: string
  locations?: string[]
  rawInput?: unknown
  /**
   * A complete JSON object reassembled from the streamed tool_call `content`
   * text (e.g. Kimi Code sends cumulative argument JSON as text updates).
   * Only a fully-parsed plain object is exposed; free text is never mined.
   */
  argumentsFromContent?: Record<string, unknown>
  /** Paths from ACP `diff` content entries of the latest tool_call update. */
  diffPaths?: string[]
}

type SessionUpdateLike = {
  sessionUpdate?: string
  toolCallId?: unknown
  kind?: unknown
  title?: unknown
  locations?: unknown
  rawInput?: unknown
  content?: unknown
}

type PermissionToolCallLike = {
  toolCallId?: unknown
  kind?: unknown
  title?: unknown
  locations?: unknown
  rawInput?: unknown
}

function locationPaths(locations: unknown): string[] | undefined {
  if (!Array.isArray(locations)) return undefined
  return locations.flatMap((entry) => {
    if (entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string') {
      return [(entry as { path: string }).path]
    }
    return []
  })
}

interface ContentEvidence {
  argumentsFromContent?: Record<string, unknown>
  diffPaths?: string[]
}

/**
 * An ACP update's `content` replaces the previous content, so only the latest
 * array matters. Text entries carry cumulative argument JSON on some clients
 * (Kimi Code); a complete parse into a plain object is usable evidence, a
 * partial or non-object parse is dropped. `diff` entries carry explicit paths.
 */
function contentEvidence(content: unknown): ContentEvidence {
  if (!Array.isArray(content)) return {}
  const text = content.flatMap((entry) => {
    if (entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'content') {
      const inner = (entry as { content?: unknown }).content
      if (inner && typeof inner === 'object' && (inner as { type?: unknown }).type === 'text'
        && typeof (inner as { text?: unknown }).text === 'string') {
        return [(inner as { text: string }).text]
      }
    }
    return []
  }).join('')
  const evidence: ContentEvidence = {}
  if (text.length > 0) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        evidence.argumentsFromContent = parsed as Record<string, unknown>
      }
    } catch {
      /* partial or non-JSON argument text is not evidence */
    }
  }
  const diffPaths = content.flatMap((entry) => {
    if (entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'diff') {
      const path = (entry as { path?: unknown }).path
      if (typeof path === 'string' && path.length > 0) return [path]
    }
    return []
  })
  if (diffPaths.length > 0) evidence.diffPaths = diffPaths
  return evidence
}

export class ToolCallTracker {
  private readonly calls = new Map<string, ToolCallContext & { content?: unknown }>()

  observe(update: SessionUpdateLike): void {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (typeof update.toolCallId !== 'string' || update.toolCallId.length === 0) return
    const remembered = this.calls.get(update.toolCallId) ?? {}
    if (typeof update.kind === 'string' && update.kind.length > 0) remembered.kind = update.kind
    if (typeof update.title === 'string' && update.title.length > 0) remembered.title = update.title
    const paths = locationPaths(update.locations)
    if (paths !== undefined) remembered.locations = paths
    if (update.rawInput !== undefined && update.rawInput !== null) remembered.rawInput = update.rawInput
    if (update.content !== undefined) remembered.content = update.content
    this.calls.set(update.toolCallId, remembered)
  }

  /** Request fields win; remembered context fills whatever the request omits. */
  merge(request: PermissionToolCallLike): ToolCallContext {
    const remembered = typeof request.toolCallId === 'string' ? this.calls.get(request.toolCallId) : undefined
    const merged: ToolCallContext = {}
    const kind = typeof request.kind === 'string' && request.kind.length > 0 ? request.kind : remembered?.kind
    if (kind !== undefined) merged.kind = kind
    const title = typeof request.title === 'string' && request.title.length > 0 ? request.title : remembered?.title
    if (title !== undefined) merged.title = title
    const requestPaths = locationPaths(request.locations)
    const paths = requestPaths !== undefined && requestPaths.length > 0 ? requestPaths : remembered?.locations
    if (paths !== undefined && paths.length > 0) merged.locations = paths
    const rawInput = request.rawInput !== undefined && request.rawInput !== null ? request.rawInput : remembered?.rawInput
    if (rawInput !== undefined) merged.rawInput = rawInput
    if (merged.rawInput === undefined && remembered !== undefined) {
      const evidence = contentEvidence(remembered.content)
      if (evidence.argumentsFromContent !== undefined) merged.argumentsFromContent = evidence.argumentsFromContent
      if (evidence.diffPaths !== undefined) merged.diffPaths = evidence.diffPaths
    }
    return merged
  }
}
