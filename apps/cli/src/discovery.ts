import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface Discovery {
  baseURL: string
  dataDir: string
}

/** Service URL and data directory a stateless client attaches to. */
export function discover(env: NodeJS.ProcessEnv, repoRoot: string): Discovery {
  return {
    baseURL: env.ALLMIND_URL || `http://127.0.0.1:${env.ALLMIND_PORT || '47831'}`,
    dataDir: resolve(env.ALLMIND_DATA_DIR || join(repoRoot, '.allmind')),
  }
}

/** The service or its credential could not be found; exit code 3. */
export class DiscoveryError extends Error {}

export function loadToken(env: NodeJS.ProcessEnv, dataDir: string): string {
  const fromEnv = env.ALLMIND_TOKEN
  if (fromEnv) return fromEnv.trim()
  const file = join(dataDir, 'agent-token')
  try {
    const token = readFileSync(file, 'utf8').trim()
    if (token) return token
  } catch { /* Reported below as a discovery failure. */ }
  throw new DiscoveryError(
    `No agent token at ${file}. Is the local ALLMIND service running? Start it with pnpm start.`)
}
