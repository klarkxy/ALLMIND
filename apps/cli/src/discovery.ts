import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface Discovery {
  baseURL: string
  dataDir: string
}

/** Service URL and data directory a stateless client attaches to. */
export function discover(env: NodeJS.ProcessEnv, repoRoot: string): Discovery {
  return {
    baseURL: env.LACHESIS_URL || `http://127.0.0.1:${env.LACHESIS_PORT || '47831'}`,
    dataDir: resolve(env.LACHESIS_DATA_DIR || join(repoRoot, '.lachesis')),
  }
}

/** The service or its credential could not be found; exit code 3. */
export class DiscoveryError extends Error {}

export function loadToken(env: NodeJS.ProcessEnv, dataDir: string): string {
  const fromEnv = env.LACHESIS_TOKEN
  if (fromEnv) return fromEnv.trim()
  const file = join(dataDir, 'agent-token')
  try {
    const token = readFileSync(file, 'utf8').trim()
    if (token) return token
  } catch { /* Reported below as a discovery failure. */ }
  throw new DiscoveryError(
    `No agent token at ${file}. Is the local Lachesis service running? Start it with pnpm start.`)
}
