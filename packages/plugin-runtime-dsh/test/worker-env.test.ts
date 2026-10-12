import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stripWorkerCredentialEnv } from '../src/worker-env.ts'

test('stripWorkerCredentialEnv strips publishing and VCS credentials but keeps model keys', () => {
  const env: NodeJS.ProcessEnv = {
    GITHUB_TOKEN: 'gh-token',
    GH_TOKEN: 'gh',
    GH_ENTERPRISE_TOKEN: 'ghe',
    GITHUB_ENTERPRISE_TOKEN: 'ghet',
    GITLAB_TOKEN: 'gl',
    CI_JOB_TOKEN: 'ci',
    BITBUCKET_TOKEN: 'bb',
    NPM_TOKEN: 'npm',
    NODE_AUTH_TOKEN: 'node',
    YARN_NPM_AUTH_TOKEN: 'yarn',
    CARGO_REGISTRY_TOKEN: 'cargo',
    PYPI_TOKEN: 'pypi',
    TWINE_USERNAME: 'twine-user',
    TWINE_PASSWORD: 'twine-pass',
    NUGET_API_KEY: 'nuget',
    DOCKER_PASSWORD: 'docker-pass',
    DOCKER_AUTH_CONFIG: 'docker-auth',
    AWS_ACCESS_KEY_ID: 'aws-id',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    AWS_SESSION_TOKEN: 'aws-session',
    AZURE_CLIENT_SECRET: 'azure-secret',
    AZURE_DEVOPS_EXT_PAT: 'ado-pat',
    GOOGLE_APPLICATION_CREDENTIALS: 'gac',
    VERCEL_TOKEN: 'vercel',
    NETLIFY_AUTH_TOKEN: 'netlify',
    CLOUDFLARE_API_TOKEN: 'cf',
    HEROKU_API_KEY: 'heroku',
    SSH_AUTH_SOCK: 'sock',
    OPENAI_API_KEY: 'model-openai',
    ANTHROPIC_API_KEY: 'model-anthropic',
    OCG_GATEWAY_KEY: 'gateway',
    DEEPSEEK_API_KEY: 'model-deepseek',
    KEEP_ME: 'still-here',
  }
  const stripped = [
    'GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
    'GITLAB_TOKEN', 'CI_JOB_TOKEN', 'BITBUCKET_TOKEN', 'NPM_TOKEN', 'NODE_AUTH_TOKEN',
    'YARN_NPM_AUTH_TOKEN', 'CARGO_REGISTRY_TOKEN', 'PYPI_TOKEN', 'TWINE_USERNAME',
    'TWINE_PASSWORD', 'NUGET_API_KEY', 'DOCKER_PASSWORD', 'DOCKER_AUTH_CONFIG',
    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
    'AZURE_CLIENT_SECRET', 'AZURE_DEVOPS_EXT_PAT', 'GOOGLE_APPLICATION_CREDENTIALS',
    'VERCEL_TOKEN', 'NETLIFY_AUTH_TOKEN', 'CLOUDFLARE_API_TOKEN', 'HEROKU_API_KEY',
    'SSH_AUTH_SOCK',
  ]
  const out = stripWorkerCredentialEnv(env)
  for (const name of stripped) {
    assert.equal(out[name], undefined, `${name} must be stripped`)
  }
  assert.equal(out.OPENAI_API_KEY, 'model-openai')
  assert.equal(out.ANTHROPIC_API_KEY, 'model-anthropic')
  assert.equal(out.OCG_GATEWAY_KEY, 'gateway')
  assert.equal(out.DEEPSEEK_API_KEY, 'model-deepseek')
  assert.equal(out.KEEP_ME, 'still-here')
})

test('stripWorkerCredentialEnv disables credential prompts and resets the credential helper', () => {
  const out = stripWorkerCredentialEnv({})
  assert.equal(out.GIT_TERMINAL_PROMPT, '0')
  assert.equal(out.GCM_INTERACTIVE, 'never')
  assert.equal(out.GIT_ASKPASS, '')
  assert.equal(out.SSH_ASKPASS, '')
  const count = Number(out.GIT_CONFIG_COUNT)
  assert.ok(count >= 1)
  const values = Object.entries(out).filter(([key]) => key.startsWith('GIT_CONFIG_KEY_'))
  const pair = values.find(([key]) => out[`GIT_CONFIG_VALUE_${key.slice('GIT_CONFIG_KEY_'.length)}`] === ''
    && out[key] === 'credential.helper')
  assert.ok(pair, 'credential.helper override must be present')
})

test('stripWorkerCredentialEnv appends after an existing GIT_CONFIG_COUNT set', () => {
  const out = stripWorkerCredentialEnv({
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraheader',
    GIT_CONFIG_VALUE_0: 'x',
  })
  assert.equal(out.GIT_CONFIG_COUNT, '2')
  assert.equal(out.GIT_CONFIG_KEY_0, 'http.extraheader')
  assert.equal(out.GIT_CONFIG_VALUE_0, 'x')
  assert.equal(out.GIT_CONFIG_KEY_1, 'credential.helper')
  assert.equal(out.GIT_CONFIG_VALUE_1, '')
})
