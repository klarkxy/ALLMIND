import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SubprocessHost } from '../src/subprocess.ts'
import { cliEnv } from '../src/cli/command.ts'
import { preserveModelCredentialEnv, stripWorkerCredentialEnv } from '../src/worker-env.ts'
import { makeWorkspace } from './helpers.ts'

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

test('preserveModelCredentialEnv keeps explicit overrides and tombstones', () => {
  const env: NodeJS.ProcessEnv = {
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: 'fake-anthropic-override',
    GITHUB_TOKEN: 'fake-github-explicit',
  }
  preserveModelCredentialEnv(env, {
    openai_api_key: 'fake-openai-ambient',
    ANTHROPIC_API_KEY: 'fake-anthropic-ambient',
    OCG_GATEWAY_KEY: 'fake-ocg-marker',
    KIMI_API_KEY: 'fake-kimi-marker',
    KIMI_MODEL_API_KEY: 'fake-kimi-model-marker',
    CODEX_API_KEY: 'fake-codex-marker',
    GITHUB_TOKEN: 'fake-github-ambient',
    RANDOM_PASSWORD: 'fake-password-marker',
  })
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.ANTHROPIC_API_KEY, 'fake-anthropic-override')
  assert.equal(env.OCG_GATEWAY_KEY, 'fake-ocg-marker')
  assert.equal(env.KIMI_API_KEY, 'fake-kimi-marker')
  assert.equal(env.KIMI_MODEL_API_KEY, 'fake-kimi-model-marker')
  assert.equal(env.CODEX_API_KEY, 'fake-codex-marker')
  assert.equal(env.GITHUB_TOKEN, 'fake-github-explicit')
  assert.equal(env.RANDOM_PASSWORD, undefined)
})

test('CLI subprocess receives allowlisted model markers and drops denied ones', async () => {
  const ambient = {
    OPENAI_API_KEY: 'fake-openai-ambient',
    ANTHROPIC_API_KEY: 'fake-anthropic-ambient',
    OCG_GATEWAY_KEY: 'fake-ocg-marker',
    GROK_API_KEY: 'fake-grok-marker',
    GITHUB_TOKEN: 'fake-github-ambient',
    NPM_TOKEN: 'fake-npm-marker',
    AWS_SECRET_ACCESS_KEY: 'fake-aws-marker',
    HEROKU_API_KEY: 'fake-heroku-marker',
    RANDOM_PASSWORD: 'fake-password-marker',
  }
  const previous = new Map(Object.keys(ambient).map(name => [name, process.env[name]]))
  const workspace = await makeWorkspace('allmind-model-env-')
  const host = new SubprocessHost()
  try {
    for (const [name, value] of Object.entries(ambient)) process.env[name] = value
    await host.start()
    const env = cliEnv({
      ...workspace, harnessId: 'codex-cli', provider: 'codex', model: '',
      env: {
        OPENAI_API_KEY: undefined,
        ANTHROPIC_API_KEY: 'fake-anthropic-override',
        DEEPSEEK_API_KEY: 'fake-deepseek-override',
        GITHUB_TOKEN: 'fake-github-explicit',
      },
    }, workspace.cwd)
    const child = host.spawn({
      argv: [process.execPath, '-e', `const expected={ANTHROPIC_API_KEY:'fake-anthropic-override',DEEPSEEK_API_KEY:'fake-deepseek-override',OCG_GATEWAY_KEY:'fake-ocg-marker',GROK_API_KEY:'fake-grok-marker'}
const absent=['OPENAI_API_KEY','GITHUB_TOKEN','NPM_TOKEN','AWS_SECRET_ACCESS_KEY','HEROKU_API_KEY','RANDOM_PASSWORD']
const report={present:{},absent:{}}
for (const [name,value] of Object.entries(expected)) report.present[name]=process.env[name]===value
for (const name of absent) report.absent[name]=process.env[name]===undefined
process.stdout.write(JSON.stringify(report))`],
      cwd: workspace.cwd, env, graceMs: 1000,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 1000 } },
    })
    let output = ''
    for await (const chunk of child.stdout!) output += chunk
    await child.waitForExit()
    const report = JSON.parse(output) as { present: Record<string, boolean>; absent: Record<string, boolean> }
    for (const [name, matched] of Object.entries(report.present)) assert.equal(matched, true, name)
    for (const [name, missing] of Object.entries(report.absent)) assert.equal(missing, true, name)
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await host.dispose()
    await workspace.cleanup()
  }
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
