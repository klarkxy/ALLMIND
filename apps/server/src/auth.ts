import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'

export interface Actor {
  kind: 'browser' | 'token' | 'agent'
  id: string
  projectIds: string[] | null
  permissions: string[] | null
}

interface Token {
  hash: string
  id: string
  projectIds: string[]
  permissions: string[]
  createdAt: number
}

interface AuthData {
  version: 2
  tokens: Token[]
}

interface AuthDataV1 {
  version: 1
  setupHash: string | null
  sessions: unknown[]
  tokens: Token[]
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  return left.length === right.length && timingSafeEqual(left, right)
}

function loopbackHostname(host: string | undefined): boolean {
  if (!host) return false
  let name = host
  if (name.startsWith('[')) {
    const end = name.indexOf(']')
    if (end === -1) return false
    name = name.slice(1, end)
    if (name.startsWith(':')) return false
  } else {
    const colon = name.indexOf(':')
    if (colon !== -1) name = name.slice(0, colon)
  }
  return name === '127.0.0.1' || name === 'localhost' || name === '::1'
}

function loopbackAddress(address: string | undefined): boolean {
  if (!address) return false
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return normalized === '::1' || normalized.startsWith('127.')
}

const LOCAL_OPERATOR: Actor = {
  kind: 'browser',
  id: 'local-operator',
  projectIds: null,
  permissions: null,
}

/**
 * The local operator: a request with no `Authorization` header that demonstrably
 * comes from this machine. DNS-rebinding is countered by requiring a loopback
 * Host name; cross-origin writes and cross-site reads are rejected via Origin /
 * Sec-Fetch-Site. Browser hardening only — never grant this to Bearer clients.
 */
export function localOperator(req: IncomingMessage): Actor {
  if (!loopbackHostname(req.headers.host)) {
    throw new AuthError('invalid_host', 403, 'Lachesis only answers requests addressed to this machine')
  }
  if (!loopbackAddress(req.socket?.remoteAddress)) {
    throw new AuthError('invalid_host', 403, 'Lachesis only accepts connections from this machine')
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (req.headers.origin !== `http://${req.headers.host}`) {
      throw new AuthError('invalid_origin', 403, 'Browser origin does not match this service')
    }
  } else {
    const site = req.headers['sec-fetch-site']
    if (site === 'cross-site' || site === 'same-site') {
      throw new AuthError('invalid_origin', 403, 'This request did not come from the Lachesis page on this machine')
    }
  }
  return LOCAL_OPERATOR
}

export class AuthError extends Error {
  constructor(public readonly code: string, public readonly status: number, message: string) {
    super(message)
  }
}

const AGENT_ACTOR: Actor = {
  kind: 'agent',
  id: 'local-agent',
  projectIds: null,
  permissions: null,
}

export class AuthStore {
  private readonly path: string
  private readonly data: AuthData
  private readonly agentToken: string
  private readonly runTokens = new Map<string, Token>()

  constructor(dataRoot: string) {
    mkdirSync(dataRoot, { recursive: true })
    this.path = join(dataRoot, 'auth.json')
    this.agentToken = this.loadAgentToken(join(dataRoot, 'agent-token'))
    if (existsSync(this.path)) {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as AuthData | AuthDataV1
      if (parsed.version === 2) {
        this.data = parsed
      } else if (parsed.version === 1) {
        // Migrate: scoped tokens carry over, browser sessions and the setup
        // code are gone with the pairing model itself.
        this.data = { version: 2, tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [] }
        this.save()
      } else {
        throw new Error('Unsupported Lachesis auth data version')
      }
    } else {
      this.data = { version: 2, tokens: [] }
      this.save()
    }
  }

  /**
   * The zero-config credential for local agent entry points (HTTP, MCP, CLI).
   * It lives next to the database so only whoever can read the data directory —
   * the same trust level as the service itself — can use it.
   */
  private loadAgentToken(path: string): string {
    if (existsSync(path)) {
      const token = readFileSync(path, 'utf8').trim()
      if (token) return token
    }
    const token = randomBytes(32).toString('base64url')
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(temporary, token, { mode: 0o600 })
    renameSync(temporary, path)
    return token
  }

  private save(): void {
    const temporary = `${this.path}.${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(temporary, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    renameSync(temporary, this.path)
  }

  authenticate(req: IncomingMessage, permission: string, projectId?: string): Actor {
    if (req.headers.authorization !== undefined) {
      const actor = this.authenticateToken(req)
      // The local agent token is trusted for every route permission; browser-only
      // endpoints still reject it downstream on actor kind.
      if (actor.kind !== 'agent' &&
        (actor.permissions === null || (!actor.permissions.includes(permission) && !actor.permissions.includes('*')))) {
        throw new AuthError('permission_denied', 403, 'This token cannot perform the requested action')
      }
      if (projectId && actor.projectIds !== null && !actor.projectIds.includes(projectId)) {
        throw new AuthError('project_denied', 403, 'This token cannot access the project')
      }
      return actor
    }
    return localOperator(req)
  }

  authenticateToken(req: IncomingMessage): Actor {
    const header = req.headers.authorization
    if (!header?.startsWith('Bearer ')) throw new AuthError('authentication_required', 401, 'Provide a bearer token')
    const bearer = header.slice(7)
    const hash = sha(bearer)
    // Compare hashes so the agent token length is never observable.
    if (equal(sha(this.agentToken), hash)) return AGENT_ACTOR
    const token = this.data.tokens.find((item) => equal(item.hash, hash))
      ?? [...this.runTokens.values()].find((item) => equal(item.hash, hash))
    if (!token) throw new AuthError('invalid_token', 401, 'The access token is invalid')
    return { kind: 'token', id: token.id, projectIds: token.projectIds, permissions: token.permissions }
  }

  createToken(projectIds: string[], permissions: string[]): { token: string; id: string } {
    const token = randomBytes(32).toString('base64url')
    const id = randomBytes(8).toString('hex')
    this.data.tokens.push({ hash: sha(token), id, projectIds, permissions, createdAt: Date.now() })
    this.save()
    return { token, id }
  }

  /** Process-local capabilities: a restart invalidates every worker token. */
  createWorkerToken(projectId: string, runId: string): { token: string; revoke: () => void } {
    const token = randomBytes(32).toString('base64url')
    const id = `worker:${runId}:${randomBytes(8).toString('hex')}`
    this.runTokens.set(id, { id, hash: sha(token), projectIds: [projectId],
      permissions: ['issue.read', 'delivery.read', 'run.read'], createdAt: Date.now() })
    return { token, revoke: () => { this.runTokens.delete(id) } }
  }

  revokeWorkerTokens(): void { this.runTokens.clear() }

  revokeToken(id: string): boolean {
    const before = this.data.tokens.length
    this.data.tokens = this.data.tokens.filter((token) => token.id !== id)
    if (this.data.tokens.length !== before) this.save()
    return this.data.tokens.length !== before
  }

  listTokens(): Array<{ id: string; projectIds: string[]; permissions: string[]; createdAt: number }> {
    return this.data.tokens.map(({ id, projectIds, permissions, createdAt }) => ({ id, projectIds, permissions, createdAt }))
  }
}
