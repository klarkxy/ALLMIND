import type { IncomingMessage, ServerResponse } from 'node:http'
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, McpServer, type AuthInfo } from '@modelcontextprotocol/server'
import { AGENT_TOOLS } from '@lachesis/contracts/agent-tools'
import type { Actor } from './auth.js'
import { errorResponse } from './http.js'

/** The verified caller identity carried through from the bearer credential. */
export type McpActor = Actor & { kind: 'agent' | 'token' }

export interface McpAdapterOptions {
  /** Verify the bearer before any MCP request is dispatched; rejects with 401/403. */
  authenticate(req: IncomingMessage): McpActor | Promise<McpActor>
  /** Run one agent tool as the verified actor. */
  call(name: string, input: unknown, actor: McpActor): Promise<unknown>
}

export interface McpHttpHandler {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>
  close(): Promise<void>
}

function isAgentActor(value: unknown): value is McpActor {
  if (typeof value !== 'object' || value === null) return false
  const actor = value as Partial<Actor>
  return (actor.kind === 'agent' || actor.kind === 'token') && typeof actor.id === 'string' && actor.id.length > 0 &&
    (actor.projectIds === null || (Array.isArray(actor.projectIds) && actor.projectIds.every((item) => typeof item === 'string'))) &&
    (actor.permissions === null || (Array.isArray(actor.permissions) && actor.permissions.every((item) => typeof item === 'string')))
}

/**
 * The Model Context Protocol encoding of the agent tool table: a Streamable
 * HTTP endpoint that validates the bearer and calls the same AgentTools the
 * HTTP route and the CLI use. Mount on a loopback Node HTTP server at `/mcp`.
 */
export function createMcpHttpHandler(options: McpAdapterOptions): McpHttpHandler {
  const handler = createMcpHandler(({ authInfo }) => {
    const actor = authInfo?.extra?.actor
    if (!isAgentActor(actor)) throw new Error('MCP caller was not authenticated')
    const server = new McpServer({ name: 'lachesis', version: '0.1.0' })
    for (const tool of AGENT_TOOLS) {
      server.registerTool(tool.name, { description: tool.description, inputSchema: tool.input }, async (args: unknown) => {
        try {
          const result = await options.call(tool.name, args, actor)
          return { content: [{ type: 'text' as const, text: JSON.stringify({ data: result ?? null }) }] }
        } catch (error) {
          const { body } = errorResponse(error)
          return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(body) }] }
        }
      })
    }
    return server
  }, { responseMode: 'json' })
  const node = toNodeHandler(handler)
  const validateHost = localhostHostValidation()
  const validateOrigin = localhostOriginValidation()

  return {
    async handle(req, res) {
      if (!req.method || !req.url) {
        res.writeHead(400).end()
        return
      }
      if (!validateHost(req, res) || !validateOrigin(req, res)) return
      try {
        const actor = await options.authenticate(req)
        if (!isAgentActor(actor)) throw new Error('Invalid authenticated actor')
        const auth: AuthInfo = { token: '', clientId: actor.id, scopes: [], extra: { actor } }
        ;(req as IncomingMessage & { auth: AuthInfo }).auth = auth
      } catch (error) {
        const response = errorResponse(error)
        const status = response.status === 401 || response.status === 403 ? response.status : 500
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
        })
        res.end(JSON.stringify(response.body))
        return
      }
      await node(req as IncomingMessage & { method: string; url: string }, res)
    },
    close: () => handler.close(),
  }
}
