import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import * as z from 'zod'
import { discover } from '../src/discovery.ts'
import { flagsOf, parseToolArgs, toolByName, UsageError } from '../src/parse.ts'

const mainTs = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const dispatch = toolByName('dispatch')!
const wait = toolByName('wait')!

test('tool names accept kebab and snake spellings', () => {
  assert.equal(toolByName('list-projects')?.name, 'list_projects')
  assert.equal(toolByName('list_profiles')?.name, 'list_profiles')
  assert.equal(toolByName('nope'), undefined)
})

test('flags are derived from the input JSON schema', () => {
  const flags = new Map(flagsOf(dispatch).map((flag) => [flag.flag, flag]))
  assert.equal(flags.get('--request-id')?.kind, 'string')
  assert.equal(flags.get('--request-id')?.required, true)
  assert.equal(flags.get('--acceptance-criteria')?.kind, 'array')
  assert.equal(flags.get('--profile-mode')?.kind, 'string')
  assert.equal(flags.get('--attendance')?.defaultValue, 'manual')
  assert.equal(flagsOf(wait).find((flag) => flag.flag === '--timeout-sec')?.kind, 'integer')
})

test('parseToolArgs merges positional, flags, arrays and --input', () => {
  assert.deepEqual(parseToolArgs(wait, ['issue-1']), { issueId: 'issue-1' })
  assert.deepEqual(parseToolArgs(wait, ['--issue-id', 'issue-2', '--timeout-sec', '5']), { issueId: 'issue-2', timeoutSec: 5 })
  assert.deepEqual(parseToolArgs(wait, ['issue-9', '--timeout-sec=3']), { timeoutSec: 3, issueId: 'issue-9' })
  assert.deepEqual(parseToolArgs(dispatch, ['--request-id', 'r', '--project', 'p', '--title', 't', '--description', 'd',
    '--depends-on', 'a', '--depends-on=b']),
    { requestId: 'r', project: 'p', title: 't', description: 'd', dependsOn: ['a', 'b'] })
  // --input first, then flags override it.
  assert.deepEqual(parseToolArgs(wait, ['--input', '{"issueId":"from-json","timeoutSec":2}', '--timeout-sec', '7']),
    { issueId: 'from-json', timeoutSec: 7 })
  assert.throws(() => parseToolArgs(wait, ['--timeout-sec', 'x']), UsageError)
  assert.throws(() => parseToolArgs(wait, ['--timeout-sec', '1.5']), UsageError)
  assert.throws(() => parseToolArgs(wait, ['--bogus', '1']), UsageError)
  assert.throws(() => parseToolArgs(dispatch, ['extra-1', 'extra-2']), UsageError)
  assert.throws(() => parseToolArgs(toolByName('list_projects')!, ['positional']), UsageError)
  // Objects like answers only come through --input.
  assert.throws(() => parseToolArgs(toolByName('answer')!, ['--answers', '{}']), UsageError)
  assert.deepEqual(parseToolArgs(toolByName('answer')!, ['i', '--input', '{"questionId":"q","answers":{"optionId":"allow"}}']),
    { questionId: 'q', answers: { optionId: 'allow' }, issueId: 'i' })
})

test('boolean flags parse from a JSON schema', () => {
  const fake = { name: 'fake', input: z.object({ verbose: z.boolean().optional(), issueId: z.string().optional() }).strict() }
  assert.deepEqual(flagsOf(fake).map((flag) => flag.flag).sort(), ['--issue-id', '--verbose'])
  assert.deepEqual(parseToolArgs(fake, ['--verbose']), { verbose: true })
  assert.deepEqual(parseToolArgs(fake, ['--verbose=false']), { verbose: false })
})

test('discovery honors env overrides and the repo-root data dir', () => {
  const base = discover({}, '/repo')
  assert.equal(base.baseURL, 'http://127.0.0.1:47831')
  assert.equal(base.dataDir, resolve('/repo', '.allmind'))
  const custom = discover({ ALLMIND_URL: 'http://127.0.0.1:9999', ALLMIND_DATA_DIR: '/elsewhere' }, '/repo')
  assert.equal(custom.baseURL, 'http://127.0.0.1:9999')
  assert.equal(custom.dataDir, resolve('/elsewhere'))
})

interface RunResult { code: number | null; stdout: string; stderr: string }

function run(args: string[], env: NodeJS.ProcessEnv, stdin?: string): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [mainTs, ...args], {
      env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (part: string) => { stdout += part })
    child.stderr.setEncoding('utf8').on('data', (part: string) => { stderr += part })
    child.once('error', reject)
    child.once('close', (code) => resolveRun({ code, stdout, stderr }))
    child.stdin.end(stdin)
  })
}

async function stubServer(handler: (body: string, headers: Record<string, string | string[] | undefined>) =>
  { status: number; body: unknown; contentType?: string }): Promise<{ server: Server; url: string; seen: Array<{ body: string; headers: Record<string, string | string[] | undefined> }> }> {
  const seen: Array<{ body: string; headers: Record<string, string | string[] | undefined> }> = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      seen.push({ body, headers: req.headers })
      const reply = handler(body, req.headers)
      res.writeHead(reply.status, { 'Content-Type': reply.contentType ?? 'application/json' })
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('stub has no port')
  return { server, url: `http://127.0.0.1:${address.port}`, seen }
}

async function dataDir(token: string): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'allmind-cli-'))
  await writeFile(join(dir, 'agent-token'), token)
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

test('the CLI posts the tool input with the discovered bearer and prints data', { timeout: 15_000 }, async () => {
  const stub = await stubServer(() => ({ status: 200, body: { data: { done: false, timedOut: true } } }))
  const data = await dataDir('agent-secret')
  try {
    const result = await run(['check', 'issue-1'], { ALLMIND_URL: stub.url, ALLMIND_DATA_DIR: data.dir })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { done: false, timedOut: true })
    assert.equal(stub.seen.length, 1)
    assert.equal(stub.seen[0]!.headers.authorization, 'Bearer agent-secret')
    assert.deepEqual(JSON.parse(stub.seen[0]!.body), { issueId: 'issue-1' })
  } finally {
    stub.server.closeAllConnections()
    await new Promise<void>((resolve) => stub.server.close(() => resolve()))
    await data.cleanup()
  }
})

test('an unreachable service exits 3 naming the URL', { timeout: 15_000 }, async () => {
  const data = await dataDir('agent-secret')
  try {
    const result = await run(['check', 'issue-1'], { ALLMIND_URL: 'http://127.0.0.1:1', ALLMIND_DATA_DIR: data.dir })
    assert.equal(result.code, 3)
    assert.match(result.stderr, /127\.0\.0\.1:1/)
    assert.match(result.stderr, /pnpm start/)
  } finally { await data.cleanup() }
})

test('mutation request IDs are emitted before a response and accepted for replay', { timeout: 20_000 }, async () => {
  const data = await dataDir('agent-secret')
  const stub = await stubServer(() => ({ status: 200, body: { data: { commentId: 'comment-1' } } }))
  try {
    const lost = await run(['send', 'issue-1', '--text', 'hello'], { ALLMIND_URL: 'http://127.0.0.1:1', ALLMIND_DATA_DIR: data.dir })
    assert.equal(lost.code, 3)
    const requestId = JSON.parse(lost.stderr.split('\n')[0]!).requestId as string
    assert.match(requestId, /^[0-9a-f-]{36}$/)
    const replay = await run(['send', 'issue-1', '--text', 'hello', '--request-id', requestId], { ALLMIND_URL: stub.url, ALLMIND_DATA_DIR: data.dir })
    assert.equal(replay.code, 0, replay.stderr)
    assert.equal(JSON.parse(stub.seen[0]!.body).requestId, requestId)
    const rating = await run(['evaluate', 'issue-1', '--score', '5'], { ALLMIND_URL: stub.url, ALLMIND_DATA_DIR: data.dir })
    assert.equal(rating.code, 0, rating.stderr)
    assert.equal(JSON.parse(rating.stderr.trim()).requestId, JSON.parse(stub.seen[1]!.body).requestId)
  } finally {
    stub.server.closeAllConnections()
    await new Promise<void>((resolve) => stub.server.close(() => resolve()))
    await data.cleanup()
  }
})

test('a missing agent token exits 3 naming the data dir', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'allmind-cli-empty-'))
  try {
    const result = await run(['check', 'issue-1'], { ALLMIND_URL: 'http://127.0.0.1:1', ALLMIND_DATA_DIR: dir })
    assert.equal(result.code, 3)
    assert.match(result.stderr, /agent-token/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('an API error exits 1 with the error object on stderr', { timeout: 15_000 }, async () => {
  const stub = await stubServer(() => ({ status: 409, body: { error: { code: 'no_delivery', message: 'No delivery yet' } } }))
  const data = await dataDir('agent-secret')
  try {
    const result = await run(['check', 'issue-1'], { ALLMIND_URL: stub.url, ALLMIND_DATA_DIR: data.dir })
    assert.equal(result.code, 1)
    assert.deepEqual(JSON.parse(result.stderr), { error: { code: 'no_delivery', message: 'No delivery yet' } })
  } finally {
    stub.server.closeAllConnections()
    await new Promise<void>((resolve) => stub.server.close(() => resolve()))
    await data.cleanup()
  }
})

test('allmind mcp forwards one JSON-RPC line to the /mcp endpoint', { timeout: 15_000 }, async () => {
  const request = { jsonrpc: '2.0', id: 1, method: 'ping' }
  const stub = await stubServer((body) => ({ status: 200, body, contentType: 'application/json' }))
  const data = await dataDir('agent-secret')
  try {
    const result = await run(['mcp'], { ALLMIND_URL: stub.url, ALLMIND_DATA_DIR: data.dir }, `${JSON.stringify(request)}\n`)
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout.trim()), request)
    assert.equal(stub.seen[0]!.headers.authorization, 'Bearer agent-secret')
  } finally {
    stub.server.closeAllConnections()
    await new Promise<void>((resolve) => stub.server.close(() => resolve()))
    await data.cleanup()
  }
})
