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
}

type SessionUpdateLike = {
  sessionUpdate?: string
  toolCallId?: unknown
  kind?: unknown
  title?: unknown
  locations?: unknown
  rawInput?: unknown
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

export class ToolCallTracker {
  private readonly calls = new Map<string, ToolCallContext>()

  observe(update: SessionUpdateLike): void {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (typeof update.toolCallId !== 'string' || update.toolCallId.length === 0) return
    const remembered = this.calls.get(update.toolCallId) ?? {}
    if (typeof update.kind === 'string' && update.kind.length > 0) remembered.kind = update.kind
    if (typeof update.title === 'string' && update.title.length > 0) remembered.title = update.title
    const paths = locationPaths(update.locations)
    if (paths !== undefined) remembered.locations = paths
    if (update.rawInput !== undefined && update.rawInput !== null) remembered.rawInput = update.rawInput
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
    return merged
  }
}
