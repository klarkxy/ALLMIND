/**
 * Removes publishing, code-hosting and cloud credentials from a worker
 * environment and disarms interactive credential prompts. Model credentials
 * (OPENAI_API_KEY, ANTHROPIC_API_KEY, OCG_GATEWAY_KEY, DEEPSEEK_API_KEY, ...)
 * deliberately survive — the strip list is explicit, never a *_API_KEY pattern.
 * Names are tombstoned (`undefined`), the removal convention used for caller
 * env merges, so ambient copies cannot leak through either.
 */

const STRIPPED_ENV_NAMES = [
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GITLAB_TOKEN',
  'CI_JOB_TOKEN',
  'BITBUCKET_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'YARN_NPM_AUTH_TOKEN',
  'CARGO_REGISTRY_TOKEN',
  'PYPI_TOKEN',
  'TWINE_USERNAME',
  'TWINE_PASSWORD',
  'NUGET_API_KEY',
  'DOCKER_PASSWORD',
  'DOCKER_AUTH_CONFIG',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AZURE_CLIENT_SECRET',
  'AZURE_DEVOPS_EXT_PAT',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'VERCEL_TOKEN',
  'NETLIFY_AUTH_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'HEROKU_API_KEY',
  'SSH_AUTH_SOCK',
] as const

function stripped(name: string): boolean {
  const probe = process.platform === 'win32' ? name.toUpperCase() : name
  return (STRIPPED_ENV_NAMES as readonly string[]).includes(probe)
}

/**
 * Mutates and returns `env`. `ambient` supplies the inherited environment when
 * it differs from `env` itself (worker envs are often built from a caller
 * subset); tombstones are written for names found in either.
 */
export function stripWorkerCredentialEnv(env: NodeJS.ProcessEnv, ambient: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  for (const name of STRIPPED_ENV_NAMES) env[name] = undefined
  for (const key of new Set([...Object.keys(env), ...Object.keys(ambient)])) {
    if (stripped(key)) env[key] = undefined
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GCM_INTERACTIVE = 'never'
  env.GIT_ASKPASS = ''
  env.SSH_ASKPASS = ''
  // Append `credential.helper=` (empty value resets the helper list) while
  // preserving GIT_CONFIG_* entries already present in the inherited env.
  const inherited = env.GIT_CONFIG_COUNT ?? ambient.GIT_CONFIG_COUNT
  const parsed = Number.parseInt(inherited ?? '', 10)
  const next = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
  env[`GIT_CONFIG_KEY_${next}`] = 'credential.helper'
  env[`GIT_CONFIG_VALUE_${next}`] = ''
  env.GIT_CONFIG_COUNT = String(next + 1)
  return env
}
