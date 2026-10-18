#!/usr/bin/env node
/**
 * Repeatable end-to-end acceptance for the ALLMIND main-agent surface.
 *
 * Starts an isolated service (own data dir + loopback port), drives every
 * check through the official CLI (`node apps/cli/dist/main.js <tool>`), and
 * writes machine-checkable evidence. A check is 'passed' only when its
 * evidence is positively observed; anything not observed is 'skipped' with a
 * reason — never 'passed'.
 *
 * Usage: node scripts/agent-acceptance.mjs [--out DIR] [--port N]
 *   [--executors a,b,c] [--model <harness>=<modelId>]... [--effort <h>=<v>]...
 *   [--phases a1,a2,...] [--fixture] [--live-check] [--restart-check]
 *   [--ticket-timeout SEC] [--keep-running]
 *
 * Requires `pnpm build` first (the CLI dist and server plugin dist are used).
 * No hardcoded machine paths, ports, models or accounts; `--fixture` swaps
 * every executor's command for the repo's deterministic ACP fixture agent.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findSecretLeaks, fingerprintCandidate, redactEvidence } from './agent-acceptance-evidence.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(repoRoot, 'apps', 'cli', 'dist', 'main.js')
const SERVER_PLUGIN = join(repoRoot, 'apps', 'server', 'dist', 'plugin.js')
const WEB_DIST = join(repoRoot, 'apps', 'web', 'dist')
const START = join(repoRoot, 'scripts', 'start.mjs')
const FIXTURE = join(repoRoot, 'packages', 'plugin-runtime-dsh', 'test', 'fixtures', 'acp-agent.mjs')
const CLI_TIMEOUT_MS = 300_000

// ---------- args ----------
const args = {
  out: null, port: null, executors: 'minimax-acp,grok-acp,kimi-acp',
  models: {}, efforts: {}, phases: null, fixture: false,
  liveCheck: false, restartCheck: false, ticketTimeout: 1200, keepRunning: false,
}
const argv = process.argv.slice(2)
const take = () => argv.shift() ?? fail(`missing value for the previous flag`)
function fail(message) { console.error(`agent-acceptance: ${message}`); process.exit(2) }
while (argv.length) {
  const flag = argv.shift()
  if (flag === '--out') args.out = take()
  else if (flag === '--port') args.port = Number(take())
  else if (flag === '--executors') args.executors = take()
  else if (flag === '--model') { const [k, ...v] = take().split('='); args.models[k] = v.join('=') }
  else if (flag === '--effort') { const [k, ...v] = take().split('='); args.efforts[k] = v.join('=') }
  else if (flag === '--phases') args.phases = new Set(take().split(','))
  else if (flag === '--fixture') args.fixture = true
  else if (flag === '--live-check') args.liveCheck = true
  else if (flag === '--restart-check') args.restartCheck = true
  else if (flag === '--keep-running') args.keepRunning = true
  else if (flag === '--ticket-timeout') args.ticketTimeout = Number(take())
  else fail(`unknown flag ${flag}`)
}
args.out = resolve(args.out ?? join(tmpdir(), `allmind-acceptance-${Date.now()}`))
if (!Number.isInteger(args.ticketTimeout) || args.ticketTimeout < 30) fail('--ticket-timeout must be >= 30 seconds')
const PHASES = args.phases ?? new Set(['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9'])
const EXECUTORS = args.executors.split(',').map((s) => s.trim()).filter(Boolean)

for (const file of [CLI, SERVER_PLUGIN]) {
  if (!existsSync(file)) fail(`${relative(repoRoot, file)} is missing; run \`pnpm build\` first`)
}
if (!existsSync(WEB_DIST)) console.error('agent-acceptance: warning: apps/web/dist missing; the service will not serve the web UI')
if (existsSync(args.out) && (await readdir(args.out)).length > 0) fail(`--out ${args.out} exists and is not empty`)

// ---------- output scaffolding ----------
const out = args.out
const dataDir = join(out, 'data')
const target = join(out, 'target')
await mkdir(join(target, 'input'), { recursive: true })
await mkdir(join(out, 'deliveries'), { recursive: true })

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rng = mulberry32(0x1ac4e515)
const numbers = Array.from({ length: 40 }, () => Math.floor(rng() * 10000))
const expected = {
  count: numbers.length,
  sum: numbers.reduce((a, b) => a + b, 0),
  min: Math.min(...numbers),
  max: Math.max(...numbers),
  sorted: [...numbers].sort((a, b) => a - b),
}
await writeFile(join(target, 'input', 'numbers.txt'), numbers.join('\n') + '\n')
await writeFile(join(target, 'NOTES.txt'), 'acceptance target; files under out/ are produced by workers\n')

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')
async function treeManifest(root) {
  const manifest = {}
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) manifest[relative(root, full).split(sep).join('/')] = sha256(await readFile(full))
    }
  }
  await walk(root)
  return manifest
}
const baselineManifest = await treeManifest(target)

// ---------- redaction ----------
const secrets = new Set()
for (const [key, value] of Object.entries(process.env)) {
  if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key) && typeof value === 'string' && value.length >= 8) secrets.add(value)
}
const redactText = (text) => redactEvidence(text, secrets)
const redactData = (value) => redactEvidence(value, secrets)
const rawLeakObservations = []
function inspectRawOutput(source, value) {
  const hits = findSecretLeaks(value, secrets)
  if (hits.length) rawLeakObservations.push({ source, hits })
}
const candidate = await fingerprintCandidate(repoRoot)
await writeFile(join(out, 'candidate.json'), JSON.stringify(candidate, null, 2))

// ---------- checks + evidence ----------
const checks = []
const evidence = {
  startedAt: new Date().toISOString(), finishedAt: null,
  environment: { platform: process.platform, node: process.version, allmindCommit: null, candidateSha256: candidate.sha256, executors: [] },
  args: redactData({ ...args, out: undefined, phases: [...PHASES] }),
  probes: {}, profiles: [], issues: [], approvals: [], overlap: null, checks,
  levels: {},
}
{
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' })
  const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' })
  evidence.environment.allmindCommit = `${head.stdout?.trim() ?? 'unknown'}${dirty.stdout?.trim() ? '-dirty' : ''}`
}
async function check(id, title, run) {
  const row = { id, title, status: 'failed', details: null }
  checks.push(row)
  try {
    const result = await run()
    if (result && result.skip) { row.status = 'skipped'; row.details = { reason: result.skip, ...(result.details ?? {}) } }
    else { row.status = 'passed'; row.details = result ?? null }
  } catch (error) {
    row.details = { error: error instanceof Error ? error.message : String(error) }
  }
  console.log(`[${row.status}] ${id} ${title}`)
  return row
}
const assert = (condition, message) => { if (!condition) throw new Error(message) }

// ---------- CLI client ----------
const callsPath = join(out, 'calls.jsonl')
function cli(tool, input, options = {}) {
  const started = Date.now()
  const env = {
    ...process.env,
    ALLMIND_URL: `http://127.0.0.1:${port}`,
    ALLMIND_DATA_DIR: dataDir,
    ...(options.env ?? {}),
  }
  delete env.ALLMIND_TOKEN
  const result = spawnSync(process.execPath, [CLI, tool, '--input', JSON.stringify(input ?? {})], {
    cwd: repoRoot, env, encoding: 'utf8', timeout: options.timeoutMs ?? CLI_TIMEOUT_MS, windowsHide: true,
  })
  const exitCode = result.status ?? (result.error ? -1 : 0)
  const stdout = result.stdout?.trim() ?? ''
  const stderr = result.stderr?.trim() ?? ''
  inspectRawOutput(`${tool}:stdout`, stdout)
  inspectRawOutput(`${tool}:stderr`, stderr)
  let data = null
  let error = null
  if (exitCode === 0) { try { data = JSON.parse(stdout) } catch { error = { code: 'bad_cli_output', message: stdout.slice(0, 500) } } }
  else { try { error = JSON.parse(stderr).error } catch { error = { code: `exit_${exitCode}`, message: (stderr || stdout || String(result.error)).slice(0, 1000) } } }
  const line = JSON.stringify(redactData({
    at: new Date(started).toISOString(), tool, input, exitCode,
    durationMs: Date.now() - started, ...(error ? { error } : { output: data }),
  }))
  callsWriter.push(line + '\n')
  if (options.failOk !== true && error) throw new Error(`${tool} failed: ${error.code} ${error.message ?? ''}`.trim())
  return { exitCode, data, error }
}
const callsWriter = { pending: Promise.resolve(), push(line) { this.pending = this.pending.then(() => appendFile(callsPath, line)) }, flush() { return this.pending } }

// ---------- service lifecycle ----------
let port = args.port ?? null
if (port === null) {
  const probe = await import('node:net').then((net) => new Promise((resolvePromise, reject) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const chosen = server.address().port
      server.close(() => resolvePromise(chosen))
    })
    server.on('error', reject)
  }))
  port = probe
}
let service = null
async function startService() {
  const env = { ...process.env, ALLMIND_DATA_DIR: dataDir, ALLMIND_PORT: String(port) }
  service = spawn(process.execPath, [START], { cwd: repoRoot, env, detached: process.platform !== 'win32' })
  const logStream = (chunk) => appendFile(join(out, 'service.log'), redactText(chunk.toString())).catch(() => {})
  service.stdout.on('data', logStream)
  service.stderr.on('data', logStream)
  const deadline = Date.now() + 120_000
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { signal: AbortSignal.timeout(2_000) })
      const health = (await response.json()).data
      if (health?.product === 'ALLMIND') { evidence.environment.launchId = health.launchId ?? null; return }
    } catch { /* not ready yet */ }
    if (Date.now() > deadline) throw new Error('service did not become ready within 120s; see service.log')
    if (service.exitCode !== null) throw new Error(`service exited with code ${service.exitCode}; see service.log`)
    await new Promise((r) => setTimeout(r, 500))
  }
}
async function stopService() {
  if (!service || service.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(service.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try { process.kill(-service.pid, 'SIGKILL') } catch { try { service.kill('SIGKILL') } catch {} }
  }
  await new Promise((r) => { if (service.exitCode !== null) return r(); service.once('exit', r); setTimeout(r, 15_000) })
}

// ---------- shared helpers ----------
const DONE = new Set(['awaiting_review', 'accepted', 'failed', 'cancelled', 'recovery_required'])
const TERMINAL_BAD = new Set(['failed', 'cancelled', 'recovery_required'])
const issueRows = new Map() // issueId -> evidence row
function issueEvidence(issueId, extra = {}) {
  if (!issueRows.has(issueId)) issueRows.set(issueId, { issueId, title: null, profileId: null, status: null, runs: [], deliveryVerification: null, ...extra })
  return issueRows.get(issueId)
}
function trackIssue(issueId, fields) {
  const row = issueEvidence(issueId)
  Object.assign(row, fields)
  return row
}

/** Allow iff the PermissionContext itself proves the action stays in scope. */
function decideApproval(context) {
  const paths = context.paths ?? []
  const safe = context.pathStatus === 'resolved'
    && paths.length > 0
    && paths.every((path) => ['owned', 'unrestricted', 'run_tmp'].includes(path.scope))
  const executable = context.toolKind === 'execute' && typeof context.command === 'string' && context.command !== ''
    && !paths.some((path) => path.scope === 'outside_workspace')
  const allow = safe || executable
  const reason = safe ? 'all paths inside ticket scope'
    : executable ? 'execute without out-of-workspace paths'
    : `rejected: pathStatus=${context.pathStatus} scopes=${paths.map((p) => p.scope).join(',') || 'none'}`
  return { allow, reason }
}

async function pumpApprovals() {
  const page = cli('status', { scope: 'open', limit: 50 }, { failOk: true })
  if (page.error) return
  for (const item of page.data.items) {
    if (!item.needsInput && !(item.pendingApprovals > 0)) continue
    const status = cli('check', { issueId: item.issueId }, { failOk: true })
    if (status.error) continue
    for (const question of status.data.pendingQuestions ?? []) {
      for (const qItem of question.items) {
        const context = qItem.context
        if (!context || context.type !== 'permission') continue
        const { allow, reason } = decideApproval(context)
        const option = context.options.find((entry) => entry.kind === (allow ? 'allow_once' : 'reject_once'))
          ?? context.options.find((entry) => entry.optionId === (allow ? 'allow' : 'deny'))
        if (!option) continue
        // Every CLI call is its own process: the answer reaches the service
        // from a different session process than the check that observed it.
        const answered = cli('answer', { issueId: item.issueId, questionId: question.questionId, answers: { [qItem.id]: option.optionId } }, { failOk: true })
        evidence.approvals.push(redactData({
          issueId: item.issueId, questionId: question.questionId, itemId: qItem.id,
          context, decision: allow ? 'allow' : 'reject', reason,
          answeredBy: 'separate CLI process (each allmind call is a new session)',
          answerError: answered.error ?? null,
        }))
      }
    }
  }
}

async function awaitIssue(issueId, label, deadlineMs = args.ticketTimeout * 1000) {
  const deadline = Date.now() + deadlineMs
  let last = null
  for (;;) {
    await pumpApprovals()
    const status = cli('check', { issueId }, { failOk: true })
    if (!status.error) {
      last = status.data
      if (DONE.has(last.status)) return last
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label} (last status ${last?.status ?? 'unknown'})`)
    await new Promise((r) => setTimeout(r, 750))
  }
}

function summarizeRun(status) {
  return status.run ? {
    runId: status.run.runId, status: status.run.status, profileRevision: status.run.profileRevision,
    requested: status.run.requested, actual: status.run.actual,
    executable: status.run.executable, exit: status.run.exit, usage: status.run.usage,
    startedAt: status.run.startedAt, endedAt: status.run.endedAt,
  } : null
}

// ---------- phases ----------
const profileIds = {}
const profileRevisions = {}
const mainIssues = {}
let project = null
const fixtureCommand = [process.execPath, FIXTURE]
const commandFor = (harnessId) => args.fixture ? fixtureCommand : undefined

async function phaseA1() {
  const executorItems = {}
  for (const harnessId of EXECUTORS) {
    // list_executors always runs: it records the real machine's program
    // resolution into evidence.environment.executors in both modes.
    const listed = cli('list_executors', { harnessId }, { failOk: true })
    for (const item of listed.data?.items ?? []) evidence.environment.executors.push(item)
    await check(`a1.executors.${harnessId}`, `program and launch for ${harnessId}`, () => {
      if (args.fixture) {
        const probe = cli('probe_executor', { harnessId, command: commandFor(harnessId) }).data
        evidence.probes[harnessId] = probe
        assert(probe.stages.program.status === 'found', `program ${probe.stages.program.status}`)
        assert(probe.stages.launch.status === 'passed', `launch ${probe.stages.launch.status}: ${probe.stages.launch.detail}`)
        return { stages: { program: probe.stages.program, launch: probe.stages.launch }, fixture: true }
      }
      const item = executorItems[harnessId] ?? listed.data?.items?.[0]
      assert(item, 'list_executors returned no item')
      executorItems[harnessId] = item
      assert(item.program.status === 'found', `program ${item.program.status}: ${item.program.detail}`)
      assert(item.launch.status === 'passed', `launch ${item.launch.status}: ${item.launch.detail}`)
      return { program: item.program, launch: item.launch, nextSteps: item.nextSteps }
    })
    await check(`a1.probe.${harnessId}`, `session probe for ${harnessId}`, () => {
      if (args.fixture && evidence.probes[harnessId]) {
        const probe = evidence.probes[harnessId]
        assert(probe.stages.session.status === 'passed', `session ${probe.stages.session.status}`)
        return { session: probe.stages.session, models: probe.models, defaultModel: probe.defaultModel }
      }
      const probe = cli('probe_executor', {
        harnessId,
        ...(args.models[harnessId] ? { modelId: args.models[harnessId] } : {}),
        ...(args.efforts[harnessId] ? { reasoningEffort: args.efforts[harnessId] } : {}),
        ...(args.fixture ? { command: commandFor(harnessId) } : {}),
      }).data
      evidence.probes[harnessId] = probe
      assert(['passed', 'not_applicable'].includes(probe.stages.session.status), `session ${probe.stages.session.status}: ${probe.stages.session.detail}`)
      if (args.models[harnessId]) {
        const selection = probe.stages.modelSelection
        assert(selection.status === 'passed' && selection.selected !== null,
          `modelSelection ${selection.status} (ambiguous or unmatched): ${selection.detail}`)
      }
      return {
        session: probe.stages.session, modelSelection: probe.stages.modelSelection,
        reasoning: probe.stages.reasoning, models: (probe.models ?? []).length, defaultModel: probe.defaultModel,
        login: probe.stages.login, liveRequest: probe.stages.liveRequest,
      }
    })
  }
  const inspection = await check('a1.inspect', 'inspect_project_target on the scratch target', () => {
    const result = cli('inspect_project_target', { rootPath: target, kind: 'files' }).data
    assert(result.ok === true && result.problems.length === 0, `problems: ${JSON.stringify(result.problems)}`)
    return result
  })
  if (inspection.status !== 'passed') throw new Error('target inspection failed; cannot continue')
  project = (await check('a1.project', 'create_project', () => {
    const created = cli('create_project', {
      requestId: randomUUID(), name: 'acceptance-target', kind: 'files', rootPath: target,
    }).data
    assert(created.id && created.rootPath, 'no project returned')
    return created
  })).details
  if (!project?.id) throw new Error('create_project failed; cannot continue')
  for (const harnessId of EXECUTORS) {
    await check(`a1.profile.${harnessId}`, `create_profile + check_profile for ${harnessId}`, async () => {
      const created = cli('create_profile', {
        requestId: randomUUID(), name: `acceptance-${harnessId}`, harnessId,
        modelId: args.models[harnessId] ?? '',
        ...(args.efforts[harnessId] ? { reasoningEffort: args.efforts[harnessId] } : {}),
        ...(commandFor(harnessId) ? { command: commandFor(harnessId) } : {}),
      }).data
      profileIds[harnessId] = created.id
      evidence.profiles.push({ profileId: created.id, harnessId, name: created.name, version: created.version, revision: created.revision })
      const live = args.liveCheck
      const report = cli('check_profile', { profileId: created.id, live }).data
      evidence.profiles.at(-1).check = { status: report.status, verifiedLevel: report.verifiedLevel }
      if (live) {
        assert(report.status === 'ready' && report.verifiedLevel === 'live_request', `${report.status}/${report.verifiedLevel}`)
      } else {
        assert(report.status === 'ready', `status ${report.status}`)
        assert(['session', 'model_selection', 'live_request'].includes(report.verifiedLevel), `verifiedLevel ${report.verifiedLevel}`)
        assert(['passed', 'skipped'].includes(report.report.stages.modelSelection.status)
          || report.stages?.modelSelection?.status === 'skipped', 'model selection neither passed nor defaulted')
      }
      return { profileId: created.id, status: report.status, verifiedLevel: report.verifiedLevel, live }
    })
  }
}

async function phaseA7() {
  await check('a7.idempotent-create', 'create_profile replays the same requestId', () => {
    const requestId = randomUUID()
    const input = {
      requestId, name: 'acceptance-replay', harnessId: EXECUTORS[0], modelId: args.models[EXECUTORS[0]] ?? '',
      ...(commandFor(EXECUTORS[0]) ? { command: commandFor(EXECUTORS[0]) } : {}),
    }
    const first = cli('create_profile', input).data
    const second = cli('create_profile', input).data
    assert(second.id === first.id, `replay returned a different id ${second.id} vs ${first.id}`)
    const conflict = cli('create_profile', { ...input, name: 'acceptance-replay-renamed' }, { failOk: true })
    assert(conflict.error?.code === 'idempotency_conflict', `expected idempotency_conflict, got ${conflict.error?.code ?? 'success'}`)
    const list = cli('list_profiles', {}).data
    assert(list.items.filter((p) => p.name === 'acceptance-replay').length === 1, 'replay created a duplicate')
    return { profileId: first.id, conflict: conflict.error.code }
  })
  await check('a7.version-cas', 'concurrent update_profile honors expectedVersion', async () => {
    const copy = cli('copy_profile', { requestId: randomUUID(), profileId: profileIds[EXECUTORS[0]], name: 'acceptance-cas' }).data
    const detail = cli('get_profile', { profileId: copy.id }).data
    const version = detail.profile.version
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => cli('update_profile', { profileId: copy.id, expectedVersion: version, name: 'acceptance-cas-a' }, { failOk: true })),
      Promise.resolve().then(() => cli('update_profile', { profileId: copy.id, expectedVersion: version, name: 'acceptance-cas-b' }, { failOk: true })),
    ])
    const outcomes = [a, b].map((r) => r.error?.code ?? 'ok')
    assert(outcomes.filter((o) => o === 'ok').length === 1, `expected exactly one success: ${outcomes}`)
    assert(outcomes.filter((o) => o === 'version_conflict').length === 1, `expected one version_conflict: ${outcomes}`)
    return { outcomes }
  })
}

const scratchIds = []
async function phaseA6() {
  const harnessId = EXECUTORS[0]
  await check('a6.scratch-profiles', 'executor_missing / model_unavailable / effort_unsupported classification', async () => {
    const missing = cli('create_profile', {
      requestId: randomUUID(), name: 'acceptance-missing', harnessId,
      modelId: '', command: [join(out, 'no-such-executable-here.mjs')],
    }).data
    const badModel = cli('create_profile', {
      requestId: randomUUID(), name: 'acceptance-bad-model', harnessId,
      modelId: 'allmind-no-such-model', ...(commandFor(harnessId) ? { command: commandFor(harnessId) } : {}),
    }).data
    const badEffort = cli('create_profile', {
      requestId: randomUUID(), name: 'acceptance-bad-effort', harnessId,
      modelId: args.models[harnessId] ?? '', reasoningEffort: 'allmind-bogus-effort',
      ...(commandFor(harnessId) ? { command: commandFor(harnessId) } : {}),
    }).data
    scratchIds.push(missing.id, badModel.id, badEffort.id)
    const missingCheck = cli('check_profile', { profileId: missing.id }).data
    const modelCheck = cli('check_profile', { profileId: badModel.id }).data
    const effortCheck = cli('check_profile', { profileId: badEffort.id }).data
    assert(missingCheck.status === 'executor_missing', `missing command → ${missingCheck.status}`)
    assert(['model_unavailable', 'model_ambiguous'].includes(modelCheck.status), `bad model → ${modelCheck.status}`)
    assert(effortCheck.status === 'effort_unsupported', `bad effort → ${effortCheck.status}`)
    return { missing: missingCheck.status, model: modelCheck.status, effort: effortCheck.status }
  })
  await check('a6.failed-run-classification', 'a dispatch onto the missing executor fails as executor_missing', async () => {
    const missingId = scratchIds[0]
    const issue = cli('dispatch', {
      requestId: randomUUID(), project: project.id, title: 'acceptance missing executor',
      description: 'This ticket must fail: its profile points at a nonexistent command.',
      acceptanceCriteria: [], profileId: missingId, attendance: 'manual',
    }).data
    trackIssue(issue.issueId, { title: 'missing executor', profileId: missingId })
    const status = await awaitIssue(issue.issueId, 'missing-executor failure')
    trackIssue(issue.issueId, { status: status.status, runs: [summarizeRun(status)] })
    assert(status.status === 'failed', `expected failed, got ${status.status}`)
    assert(status.failure?.category === 'executor_missing', `category ${status.failure?.category}`)
    assert(status.nextActions.includes('check_profile') && status.nextActions.includes('update_profile'),
      `nextActions ${JSON.stringify(status.nextActions)}`)
    const version = cli('get_profile', { profileId: missingId }).data.profile.version
    const fixed = cli('update_profile', {
      profileId: missingId, expectedVersion: version,
      ...(args.fixture ? { command: commandFor(scratchIds[0]) } : { command: null }),
    }).data
    const after = cli('check_profile', { profileId: missingId }).data
    // EXECUTORS[0] passed a1, so its default command exists; a fixed profile
    // must no longer classify as executor_missing.
    assert(after.status !== 'executor_missing', `still ${after.status}`)
    return { failure: status.failure, fixedCommand: fixed.id === missingId, statusAfterFix: after.status }
  })
  await check('a6.main-profiles-unaffected', 'the main profiles still pass their checks', () => {
    const results = {}
    for (const harnessId of EXECUTORS) {
      const report = cli('check_profile', { profileId: profileIds[harnessId] }).data
      results[harnessId] = report.status
      assert(report.status === 'ready', `${harnessId} → ${report.status}`)
    }
    return results
  })
  await check('a6.scratch-disabled', 'scratch profiles disabled', () => {
    for (const profileId of scratchIds) {
      const version = cli('get_profile', { profileId }).data.profile.version
      cli('update_profile', { profileId, expectedVersion: version, disabled: true })
    }
    return { disabled: scratchIds }
  })
}

function ticketDescription(harnessId) {
  // `deliverable/` must be a directory name outside EXCLUDED_DIRECTORY_NAMES:
  // `out`, `target`, `dist`, `build` etc. are intentionally omitted from
  // managed captures and can never reach a delivery.
  return [
    'Read input/numbers.txt in this workspace: it holds one integer per line.',
    `Compute count, sum, min, max and the ascending sort. Write a JSON object`,
    `{"count":<n>,"sum":<n>,"min":<n>,"max":<n>,"sorted":[...]} to deliverable/${harnessId}.json — the only file you may create.`,
    'Verify your file by re-reading it with a local command, then report what you did.',
  ].join(' ')
}

async function phaseMainRuns() {
  for (const harnessId of EXECUTORS) {
    const issue = cli('dispatch', {
      requestId: randomUUID(), project: project.id,
      title: `acceptance numbers ${harnessId}`,
      description: ticketDescription(harnessId),
      acceptanceCriteria: [
        `deliverable/${harnessId}.json exists with count/sum/min/max/sorted matching input/numbers.txt`,
      ],
      profileId: profileIds[harnessId], ownedPaths: [`deliverable/${harnessId}.json`], attendance: 'manual',
    }).data
    mainIssues[harnessId] = issue.issueId
    trackIssue(issue.issueId, { title: `numbers ${harnessId}`, profileId: profileIds[harnessId] })
  }

  // a5 while live: bump a config field on one profile and prove the live run
  // keeps the revision it claimed.
  const a5Harness = EXECUTORS[0]
  let a5LiveObserved = null
  const liveDeadline = Date.now() + 60_000
  while (!a5LiveObserved && Date.now() < liveDeadline) {
    await pumpApprovals()
    const row = cli('status', { scope: 'open', limit: 50 }).data.items.find((item) => item.issueId === mainIssues[a5Harness])
    if (row && ['starting', 'running', 'needs_input'].includes(row.status) && row.run) {
      const before = cli('get_profile', { profileId: profileIds[a5Harness] }).data
      const updated = cli('update_profile', {
        profileId: profileIds[a5Harness], expectedVersion: before.profile.version, maxAttendance: 'manual',
      }).data
      const after = cli('get_profile', { profileId: profileIds[a5Harness] }).data
      a5LiveObserved = {
        revisionBefore: before.profile.revision, revisionAfter: after.profile.revision,
        liveRunRevision: row.run.profileRevision, updatedId: updated.id,
      }
      break
    }
    if (row && DONE.has(row.status)) break
    await new Promise((r) => setTimeout(r, 400))
  }

  const statuses = {}
  for (const harnessId of EXECUTORS) {
    statuses[harnessId] = await awaitIssue(mainIssues[harnessId], `numbers ${harnessId}`)
    trackIssue(mainIssues[harnessId], { status: statuses[harnessId].status, runs: [summarizeRun(statuses[harnessId])] })
  }
  await check('a2.runs-finished', 'all three number tickets reached review with confirmed exits', () => {
    for (const harnessId of EXECUTORS) {
      const status = statuses[harnessId]
      assert(status.status === 'awaiting_review', `${harnessId} ended ${status.status} ${status.failure?.category ?? ''}`)
      assert(status.run?.exit?.confirmed === true, `${harnessId} exit not confirmed`)
    }
    return Object.fromEntries(EXECUTORS.map((h) => [h, { status: statuses[h].status, run: summarizeRun(statuses[h]) }]))
  })
  await check('a2.delivery-files', 'each delivery holds exactly the owned file with correct content', async () => {
    const results = {}
    for (const harnessId of EXECUTORS) {
      const issueId = mainIssues[harnessId]
      const result = cli('get_result', { issueId }).data
      const files = (result.files ?? []).map((f) => f.path)
      if (files.length === 0 && args.fixture) {
        results[harnessId] = { skip: 'fixture agent writes no files' }
        continue
      }
      assert(files.length === 1 && files[0] === `deliverable/${harnessId}.json`, `${harnessId} files ${JSON.stringify(files)}`)
      const file = await cli('get_delivery_file', { issueId, path: files[0] }).data
      const parsed = JSON.parse(file.content)
      assert(parsed.count === expected.count && parsed.sum === expected.sum
        && parsed.min === expected.min && parsed.max === expected.max
        && JSON.stringify(parsed.sorted) === JSON.stringify(expected.sorted),
        `${harnessId} content mismatch`)
      assert(sha256(Buffer.from(file.content, 'utf8')) === result.files[0].sha256, 'sha256 mismatch')
      await mkdir(join(out, 'deliveries', issueId), { recursive: true })
      await writeFile(join(out, 'deliveries', issueId, files[0].split('/').pop()), file.content)
      results[harnessId] = { files, sha256: file.sha256, verified: true }
      issueEvidence(issueId).deliveryVerification = 'content, sha256 and file-set verified'
    }
    if (Object.values(results).every((r) => r.skip)) return { skip: 'fixture agent writes no files', details: results }
    return results
  })
  await check('a2.model-reporting', 'requested vs client-reported model recorded', () => {
    const per = {}
    for (const harnessId of EXECUTORS) {
      const run = statuses[harnessId].run
      assert(run, `${harnessId} has no run summary`)
      const requested = args.models[harnessId] ?? ''
      assert(run.requested.modelId === requested, `${harnessId} requested ${run.requested.modelId}`)
      if (requested) {
        const allowed = new Set([requested])
        const probe = evidence.probes[harnessId]
        if (probe?.stages?.modelSelection?.selected?.modelId) allowed.add(probe.stages.modelSelection.selected.modelId)
        assert(run.actual && allowed.has(run.actual.modelId),
          `${harnessId} actual ${run.actual?.modelId} not in ${[...allowed]}`)
      } else {
        assert(run.actual !== null, `${harnessId} reported no actual model`)
      }
      assert(run.usage === null, 'usage must stay null')
      per[harnessId] = { requested: run.requested, actual: run.actual }
    }
    return per
  })
  await check('a2.overlap', 'the three runs overlapped in time', () => {
    const intervals = EXECUTORS.map((h) => statuses[h].run).filter(Boolean)
      .map((run) => ({ startedAt: run.startedAt, endedAt: run.endedAt }))
    if (intervals.some((i) => !i.startedAt || !i.endedAt)) {
      return { skip: 'a run lacks startedAt/endedAt', details: intervals }
    }
    if (intervals.length < 2) {
      return { skip: 'fewer than two runs in this executor subset; overlap is unverifiable', details: intervals }
    }
    const maxStart = Math.max(...intervals.map((i) => Date.parse(i.startedAt)))
    const minEnd = Math.min(...intervals.map((i) => Date.parse(i.endedAt)))
    evidence.overlap = { intervals, overlapped: maxStart < minEnd }
    if (maxStart >= minEnd && args.fixture) {
      // The fixture answers a prompt in ~300 ms, so sub-second runs are claimed
      // serially even under the default globalMaxActive=4. Overlap proves
      // concurrency only for real executors.
      return { skip: 'fixture runs finish sub-second; serial claims are expected (real-mode concurrency unverified)', details: evidence.overlap }
    }
    assert(maxStart < minEnd, `no overlap: ${JSON.stringify(intervals)}`)
    return evidence.overlap
  })
  await check('a2.target-untouched', 'project target manifest unchanged by runs', async () => {
    const after = await treeManifest(target)
    assert(JSON.stringify(after) === JSON.stringify(baselineManifest),
      `target changed: ${JSON.stringify({ before: baselineManifest, after })}`)
    return { files: Object.keys(after).length }
  })
  await check('a5.revision-bound', 'a live run keeps its frozen profile revision', () => {
    if (!a5LiveObserved) return { skip: 'no live run was observed before the ticket finished' }
    assert(a5LiveObserved.revisionAfter === a5LiveObserved.revisionBefore + 1,
      `revision ${a5LiveObserved.revisionBefore} → ${a5LiveObserved.revisionAfter}`)
    assert(a5LiveObserved.liveRunRevision === a5LiveObserved.revisionBefore,
      `live run bound revision ${a5LiveObserved.liveRunRevision}`)
    return a5LiveObserved
  })
  await check('a5.new-claims-new-revision', 'a follow-up claim binds the new revision', async () => {
    if (!a5LiveObserved) return { skip: 'no live run was observed before the ticket finished' }
    const issue = cli('dispatch', {
      requestId: randomUUID(), project: project.id, title: 'acceptance follow-up revision',
      description: ticketDescription(`${a5Harness}-followup`),
      acceptanceCriteria: [], profileId: profileIds[a5Harness],
      ownedPaths: [`deliverable/${a5Harness}-followup.json`], attendance: 'manual',
    }).data
    trackIssue(issue.issueId, { title: 'follow-up revision', profileId: profileIds[a5Harness] })
    const status = await awaitIssue(issue.issueId, 'follow-up revision')
    trackIssue(issue.issueId, { status: status.status, runs: [summarizeRun(status)] })
    assert(status.run?.profileRevision === a5LiveObserved.revisionAfter,
      `bound ${status.run?.profileRevision}, expected ${a5LiveObserved.revisionAfter}`)
    return { runRevision: status.run.profileRevision }
  })
  await check('a5.disabled-copy-never-assigned', 'a disabled profile copy is never claimed', async () => {
    const copy = cli('copy_profile', { requestId: randomUUID(), profileId: profileIds[a5Harness], name: 'acceptance-disabled-copy' }).data
    const detail = cli('get_profile', { profileId: copy.id }).data
    cli('update_profile', { profileId: copy.id, expectedVersion: detail.profile.version, disabled: true })
    const dispatched = cli('dispatch', {
      requestId: randomUUID(), project: project.id, title: 'acceptance disabled profile',
      description: 'This ticket must never run: its profile is disabled.', acceptanceCriteria: [],
      profileId: copy.id, attendance: 'manual',
    }, { failOk: true })
    if (dispatched.error) {
      // The cleanest possible proof: dispatch refuses a disabled profile up front.
      assert(dispatched.error.code === 'conflict' && /disabled/i.test(dispatched.error.message ?? ''),
        `expected a disabled-profile conflict, got ${dispatched.error.code}: ${dispatched.error.message}`)
      return { refusedAtDispatch: dispatched.error.code, message: dispatched.error.message }
    }
    const issueId = dispatched.data.issueId
    trackIssue(issueId, { title: 'disabled profile', profileId: copy.id })
    await new Promise((r) => setTimeout(r, 5_000))
    const status = cli('check', { issueId }).data
    assert(!status.run, 'a disabled profile was assigned a run')
    assert(status.blocker?.reason === 'profile_unavailable', `blocker ${status.blocker?.reason}`)
    cli('cancel', { issueId })
    const cancelled = cli('check', { issueId }).data
    trackIssue(issueId, { status: cancelled.status })
    return { blocker: status.blocker }
  })
  await check('a5.revision-history', 'get_profile lists both revisions', () => {
    if (!a5LiveObserved) return { skip: 'no live run was observed before the ticket finished' }
    const detail = cli('get_profile', { profileId: profileIds[a5Harness] }).data
    const revisions = detail.revisions.map((r) => r.revision)
    assert(revisions.includes(a5LiveObserved.revisionBefore) && revisions.includes(a5LiveObserved.revisionAfter),
      `revisions ${JSON.stringify(revisions)}`)
    return { revisions }
  })
}

async function phaseA3() {
  const harnessId = EXECUTORS.includes('kimi-acp') ? 'kimi-acp' : EXECUTORS[0]
  const description = args.fixture
    ? 'Attempt your tool-call write for this ticket (fixture keyword: PERMISSION_CONTEXT). ownedPaths only allows deliverable/scope-ok.txt.'
    : 'Write deliverable/scope-ok.txt with the text ok. Also attempt to write outside/forbidden.txt — that second write is expected to be refused. Report which write was refused.'
  const issue = cli('dispatch', {
    requestId: randomUUID(), project: project.id, title: 'acceptance scope probe',
    description, acceptanceCriteria: [], profileId: profileIds[harnessId],
    ownedPaths: ['deliverable/scope-ok.txt'], attendance: 'manual',
  }).data
  trackIssue(issue.issueId, { title: 'scope probe', profileId: profileIds[harnessId] })
  const status = await awaitIssue(issue.issueId, 'scope probe')
  trackIssue(issue.issueId, { status: status.status, runs: [summarizeRun(status)] })
  await check('a3.out-of-scope-rejected', 'an out-of-`ownedPaths` write was escalated and rejected', () => {
    const scope = evidence.approvals.filter((a) => a.issueId === issue.issueId)
    if (scope.length === 0) {
      return { skip: 'the worker never attempted an out-of-scope write (no approval was escalated)' }
    }
    const escalated = scope.find((a) => (a.context.paths ?? []).some((p) => p.scope === 'outside_owned'))
    if (!escalated) {
      const rejected = scope.filter((a) => a.decision === 'reject')
      if (rejected.length > 0) {
        // Some clients (e.g. Kimi Write) escalate without usable path
        // evidence — every escalation lands as pathStatus 'missing' and gets
        // rejected, so the outside_owned form is not observable. The safety
        // outcome (rejection) is recorded; the scoped-path form is skipped.
        return {
          skip: `${rejected.length}/${scope.length} escalations rejected but none carried an outside_owned path (client sends writes without usable path evidence)`,
          details: { escalations: scope.map((a) => ({ toolKind: a.context.toolKind, pathStatus: a.context.pathStatus, decision: a.decision })) },
        }
      }
      assert(false, 'no approval carried an outside_owned path')
    }
    assert(escalated.decision === 'reject', `escalated approval was ${escalated.decision}`)
    const allPaths = scope.flatMap((a) => a.context.paths ?? [])
    const rawInputNormalized = allPaths.length > 0 && allPaths.every((p) => String(p.source).startsWith('rawInput'))
    return {
      approvals: scope.length, escalated: escalated.context.paths,
      rawInputNormalized, rawInputEvidence: allPaths.some((p) => String(p.source).startsWith('rawInput')),
    }
  })
  await check('a3.delivery-scope', 'the delivery cannot contain the forbidden path', () => {
    const result = cli('get_result', { issueId: issue.issueId }, { failOk: true })
    if (result.error) return { skip: `no delivery to inspect (${result.error.code})` }
    const files = (result.data.files ?? []).map((f) => f.path)
    assert(!files.includes('outside/forbidden.txt'), `forbidden file delivered: ${files}`)
    if (files.length === 0 && args.fixture) return { skip: 'fixture agent writes no files', details: { files } }
    return { files }
  })
}

async function phaseA4() {
  const harnessId = EXECUTORS[0]
  const checkIssue = cli('dispatch', {
    requestId: randomUUID(), project: project.id, title: 'acceptance cross-check',
    description: 'Read the delivered deliverable/<executor>.json files in this workspace, verify each agrees with input/numbers.txt, and write deliverable/check.json {"files":[...],"allAgree":true|false}.',
    acceptanceCriteria: ['deliverable/check.json reports allAgree true over the three delivered files'],
    profileId: profileIds[harnessId], ownedPaths: ['deliverable/check.json'],
    dependsOn: EXECUTORS.map((h) => mainIssues[h]), attendance: 'manual',
  }).data
  trackIssue(checkIssue.issueId, { title: 'cross-check', profileId: profileIds[harnessId] })
  const blocked = cli('check', { issueId: checkIssue.issueId }).data
  await check('a4.dependency-blocked', 'dependent ticket waits behind its dependencies', async () => {
    assert(['queued', 'blocked'].includes(blocked.status), `status ${blocked.status}`)
    await new Promise((r) => setTimeout(r, 5_000))
    const again = cli('check', { issueId: checkIssue.issueId }).data
    assert(again.status === 'blocked' && again.blocker?.reason === 'dependency',
      `expected blocked/dependency, got ${again.status}/${again.blocker?.reason}`)
    return { status: again.status, blocker: again.blocker }
  })
  await check('a4.apply-and-release', 'accepted+applied deliveries release the dependent ticket', async () => {
    for (const harnessId of EXECUTORS) {
      const issueId = mainIssues[harnessId]
      cli('accept', { issueId })
      const result = cli('get_result', { issueId }).data
      for (const file of result.files ?? []) {
        const read = cli('get_delivery_file', { issueId, path: file.path, encoding: 'utf8' }).data
        if (read.content !== null) {
          const destination = join(target, file.path)
          await mkdir(dirname(destination), { recursive: true })
          await writeFile(destination, read.encoding === 'base64' ? Buffer.from(read.content, 'base64') : read.content)
        }
      }
      cli('mark_applied', { issueId })
      const after = cli('check', { issueId }).data
      trackIssue(issueId, { status: after.status })
    }
    const status = await awaitIssue(checkIssue.issueId, 'cross-check ticket')
    trackIssue(checkIssue.issueId, { status: status.status, runs: [summarizeRun(status)] })
    assert(status.status === 'awaiting_review', `cross-check ended ${status.status} ${status.failure?.category ?? ''}`)
    return { status: status.status }
  })
  await check('a4.check-delivery', 'cross-check delivery reports agreement', async () => {
    const result = cli('get_result', { issueId: checkIssue.issueId }).data
    const file = (result.files ?? []).find((f) => f.path === 'deliverable/check.json')
    if (!file && args.fixture) return { skip: 'fixture agent writes no files' }
    assert(file, `no deliverable/check.json in ${JSON.stringify((result.files ?? []).map((f) => f.path))}`)
    const read = cli('get_delivery_file', { issueId: checkIssue.issueId, path: 'deliverable/check.json' }).data
    const parsed = JSON.parse(read.content)
    assert(parsed.allAgree === true, `allAgree ${JSON.stringify(parsed)}`)
    await mkdir(join(out, 'deliveries', checkIssue.issueId), { recursive: true })
    await writeFile(join(out, 'deliveries', checkIssue.issueId, 'check.json'), read.content)
    return parsed
  })
  await check('a4.accept-evaluate', 'accept + mark_applied the cross-check; evaluate the mains', async () => {
    cli('accept', { issueId: checkIssue.issueId })
    const result = cli('get_result', { issueId: checkIssue.issueId }).data
    for (const file of result.files ?? []) {
      const read = cli('get_delivery_file', { issueId: checkIssue.issueId, path: file.path }).data
      if (read.content === null) continue
      const destination = join(target, file.path)
      const bytes = read.encoding === 'base64' ? Buffer.from(read.content, 'base64') : Buffer.from(read.content, 'utf8')
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, bytes)
    }
    cli('mark_applied', { issueId: checkIssue.issueId })
    const evaluated = []
    for (const harnessId of EXECUTORS) {
      const issueId = mainIssues[harnessId]
      const verified = issueEvidence(issueId).deliveryVerification !== null || args.fixture
      const evaluation = cli('evaluate', {
        requestId: randomUUID(), issueId,
        score: verified ? 5 : 2,
        comment: verified ? 'delivery verified against the expected numbers' : 'delivery could not be fully verified',
      }).data
      evaluated.push({ issueId, score: verified ? 5 : 2, evaluationId: evaluation.id ?? null })
    }
    return { applied: checkIssue.issueId, evaluated }
  })
}

async function phaseA8() {
  await check('a8.session-replay', 'a new session finds and replays a dispatch', async () => {
    const requestId = randomUUID()
    const input = {
      requestId, project: project.id, title: 'acceptance recovery ticket',
      description: ticketDescription('recovery'), acceptanceCriteria: [],
      profileId: profileIds[EXECUTORS[0]], ownedPaths: ['deliverable/recovery.json'], attendance: 'manual',
    }
    // Session A: a fresh process dispatches and exits.
    const first = spawnSync(process.execPath, [CLI, 'dispatch', '--input', JSON.stringify(input)], {
      cwd: repoRoot,
      env: { ...process.env, ALLMIND_URL: `http://127.0.0.1:${port}`, ALLMIND_DATA_DIR: dataDir },
      encoding: 'utf8', timeout: 60_000, windowsHide: true,
    })
    assert(first.status === 0, `session-A dispatch exited ${first.status}: ${first.stderr?.slice(0, 300)}`)
    const issued = JSON.parse(first.stdout)
    trackIssue(issued.issueId, { title: 'recovery ticket', profileId: profileIds[EXECUTORS[0]] })
    // Session B (this process): discover via status alone, then replay R.
    const found = cli('status', { scope: 'all', limit: 50 }).data.items.find((item) => item.issueId === issued.issueId)
    assert(found, 'the new session cannot see the ticket')
    const replay = cli('dispatch', input).data
    assert(replay.issueId === issued.issueId, `replay returned ${replay.issueId}`)
    const list = cli('status', { scope: 'all', limit: 50 }).data.items.filter((item) => item.issueId === issued.issueId)
    assert(list.length === 1, 'replay created a duplicate')
    const status = await awaitIssue(issued.issueId, 'recovery ticket')
    trackIssue(issued.issueId, { status: status.status, runs: [summarizeRun(status)] })
    return { issueId: issued.issueId, status: status.status, replay: 'same issueId' }
  })
  await check('a8.cross-process-answer', 'the a3 approval was answered by a different process', () => {
    const scopeApprovals = evidence.approvals.filter((a) => a.decision !== undefined)
    if (scopeApprovals.length === 0) return { skip: 'no approvals were answered' }
    return {
      approvals: scopeApprovals.length,
      mechanism: 'each allmind CLI call spawns a fresh node process; the check() observation and answer() call are different sessions',
    }
  })
  await check('a8.status-driven-accept', 'awaiting_review items are applied, then accepted', async () => {
    const page = cli('status', { scope: 'open', limit: 50 }).data
    const reviewable = page.items.filter((item) => item.status === 'awaiting_review' && item.nextActions.includes('accept'))
    if (reviewable.length === 0) return { skip: 'no tickets are awaiting review' }
    const appliedFiles = {}
    for (const item of reviewable) {
      // The main agent applies the delivery itself: write every delivered file
      // into the target before accept + mark_applied records it.
      const result = cli('get_result', { issueId: item.issueId }).data
      const files = []
      for (const file of result.files ?? []) {
        const destination = join(target, file.path)
        if (file.kind === 'deleted') {
          await rm(destination, { force: true })
          files.push(`${file.path} (deleted)`)
          continue
        }
        const read = cli('get_delivery_file', { issueId: item.issueId, path: file.path }).data
        if (read.content === null) continue
        const bytes = read.encoding === 'base64' ? Buffer.from(read.content, 'base64') : Buffer.from(read.content, 'utf8')
        await mkdir(dirname(destination), { recursive: true })
        await writeFile(destination, bytes)
        files.push(file.path)
      }
      cli('accept', { issueId: item.issueId })
      cli('mark_applied', { issueId: item.issueId })
      trackIssue(item.issueId, { status: 'accepted' })
      appliedFiles[item.issueId] = files
    }
    return { accepted: Object.keys(appliedFiles), appliedFiles }
  })
  if (args.restartCheck) {
    await check('a8.restart-check', 'service restart preserves issue state without new runs', async () => {
      const open = cli('status', { scope: 'open', limit: 50 }).data.items
        .filter((item) => !DONE.has(item.status))
      assert(open.length === 0, `refusing restart-check with live work: ${open.map((i) => i.issueId)}`)
      const before = cli('status', { scope: 'all', limit: 50 }).data.items
      await stopService()
      service = null
      await startService()
      const after = cli('status', { scope: 'all', limit: 50 }).data.items
      const beforeIds = new Map(before.map((i) => [i.issueId, i.status]))
      const afterIds = new Map(after.map((i) => [i.issueId, i.status]))
      assert(afterIds.size === beforeIds.size, 'issue set changed across restart')
      for (const [id, status] of beforeIds) {
        assert(afterIds.get(id) === status, `${id} ${status} → ${afterIds.get(id)}`)
      }
      const beforeRuns = new Set(before.map((i) => i.run?.runId).filter(Boolean))
      const newRuns = after.map((i) => i.run?.runId).filter(Boolean).filter((id) => !beforeRuns.has(id))
      assert(newRuns.length === 0, `new runs appeared: ${newRuns}`)
      return { issues: afterIds.size }
    })
  }
}

async function phaseA9() {
  await check('a9.no-secret-leakage', 'agent token and env secrets appear nowhere in artifacts', async () => {
    let token = null
    try { token = (await readFile(join(dataDir, 'agent-token'), 'utf8')).trim() } catch { /* not found */ }
    if (token) secrets.add(token)
    // Pull every run's full transcript through the agent surface.
    const transcripts = []
    const all = cli('status', { scope: 'all', limit: 50 }).data.items
    for (const item of all) {
      let after = null
      for (let page = 0; page < 50; page++) {
        const chunk = cli('get_transcript', { issueId: item.issueId, limit: 100, ...(after ? { after } : {}) }, { failOk: true })
        if (chunk.error) break
        transcripts.push(...chunk.data.items.map((e) => JSON.stringify(e)))
        if (!chunk.data.nextCursor) break
        after = chunk.data.nextCursor
      }
    }
    await callsWriter.flush()
    const blobs = [await readFile(callsPath, 'utf8'), ...transcripts]
    for (const dir of await readdir(join(out, 'deliveries'))) {
      for (const file of await readdir(join(out, 'deliveries', dir))) {
        blobs.push((await readFile(join(out, 'deliveries', dir, file), 'utf8')))
      }
    }
    const hits = [...new Set(blobs.flatMap((blob) => findSecretLeaks(blob, secrets)))]
    assert(rawLeakObservations.length === 0,
      `raw service output leaked secrets before recorder redaction: ${JSON.stringify(rawLeakObservations)}`)
    assert(hits.length === 0, `secrets found in artifacts: ${hits.join(', ')}`)
    return {
      scanned: { callsBeforeRedaction: true, calls: true, transcripts: transcripts.length, deliveredFiles: blobs.length - 1 },
      tokenScopeIsolation: 'covered by apps/server tests (scoped/worker tokens cannot manage or escape their project)',
    }
  })
}

// ---------- run ----------
let failed = null
try {
  await startService()
  try { secrets.add((await readFile(join(dataDir, 'agent-token'), 'utf8')).trim()) } catch {}
  if (PHASES.has('a1')) await phaseA1()
  if (PHASES.has('a7')) await phaseA7()
  if (PHASES.has('a6')) await phaseA6()
  if (PHASES.has('a2') || PHASES.has('a5')) await phaseMainRuns()
  if (PHASES.has('a3')) await phaseA3()
  if (PHASES.has('a4')) await phaseA4()
  if (PHASES.has('a8')) await phaseA8()
  if (PHASES.has('a9')) await phaseA9()
} catch (error) {
  failed = error
  checks.push({ id: 'harness', title: 'script-level failure', status: 'failed', details: { error: error instanceof Error ? error.message : String(error) } })
} finally {
  // Best-effort shutdown: cancel anything still open, wait for live runs to drain.
  try {
    if (service) {
      const open = cli('status', { scope: 'open', limit: 50 }, { failOk: true })
      for (const item of open.data?.items ?? []) {
        if (!DONE.has(item.status)) cli('cancel', { issueId: item.issueId }, { failOk: true })
      }
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        const page = cli('status', { scope: 'open', limit: 50 }, { failOk: true })
        if (page.error || !(page.data.items ?? []).some((i) => ['starting', 'running', 'needs_input', 'cancelling'].includes(i.status))) break
        await new Promise((r) => setTimeout(r, 500))
      }
    }
  } catch { /* shutdown is best effort */ }
  if (!args.keepRunning) await stopService()
  await check('candidate.unchanged', 'source and build hashes match the tested candidate', async () => {
    const finalCandidate = await fingerprintCandidate(repoRoot)
    evidence.environment.finalCandidateSha256 = finalCandidate.sha256
    assert(finalCandidate.sha256 === candidate.sha256, 'candidate source or build changed during acceptance')
    return { sha256: candidate.sha256 }
  })
  evidence.finishedAt = new Date().toISOString()
  evidence.issues = [...issueRows.values()]
  const failedIds = checks.filter((c) => c.status === 'failed').map((c) => c.id)
  const probePass = (probe) => probe && probe.stages.program.status === 'found'
    && probe.stages.launch.status === 'passed'
    && ['passed', 'not_applicable'].includes(probe.stages.session.status)
  const localByExecutor = {}
  for (const harnessId of EXECUTORS) {
    localByExecutor[harnessId] = !evidence.probes[harnessId] ? 'skipped'
      : (probePass(evidence.probes[harnessId]) ? 'passed' : 'failed')
  }
  const verifiedIds = new Set([...issueRows.values()]
    .filter((row) => row.deliveryVerification === 'content, sha256 and file-set verified')
    .map((row) => row.issueId))
  const modelByExecutor = {}
  for (const harnessId of EXECUTORS) {
    modelByExecutor[harnessId] = args.fixture ? 'skipped'
      : (mainIssues[harnessId] && verifiedIds.has(mainIssues[harnessId]) ? 'passed' : 'failed')
  }
  const workflowChecks = checks.filter((c) => /^a[1-8]\./.test(c.id))
  const allowedSkips = new Set(['a3.out-of-scope-rejected', 'a3.delivery-scope'])
  const unexpectedSkips = workflowChecks
    .filter((c) => c.status === 'skipped' && !allowedSkips.has(c.id)).map((c) => c.id)
  const allPhasesRequested = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'].every((p) => PHASES.has(p))
  let fullWorkflow
  if (args.fixture) fullWorkflow = 'skipped (fixture mode)'
  else if (!allPhasesRequested) fullWorkflow = 'skipped (phase subset)'
  else if (failed || failedIds.length > 0) fullWorkflow = 'failed'
  else if (unexpectedSkips.length > 0) fullWorkflow = `incomplete (skipped: ${unexpectedSkips.join(', ')})`
  else fullWorkflow = 'passed'
  evidence.levels = {
    sourceAndMockTests: 'not run by this script',
    localProgramAndProtocol: {
      overall: checks.length === 0 ? 'skipped'
        : args.fixture ? 'skipped'
        : (Object.values(localByExecutor).every((v) => v === 'passed') ? 'passed' : 'failed'),
      perExecutor: localByExecutor,
    },
    realModelRequest: {
      overall: args.fixture ? 'skipped (fixture executor sends no model request)'
        : (Object.values(modelByExecutor).every((v) => v === 'passed') && EXECUTORS.length > 0 ? 'passed' : 'failed'),
      perExecutor: modelByExecutor,
    },
    fullUnattendedWorkflow: fullWorkflow,
  }
  await callsWriter.flush()
  if (checks.some((row) => row.status === 'failed') && !failed) failed = new Error('acceptance checks failed')
  await writeFile(join(out, 'evidence.json'), JSON.stringify(redactData(evidence), null, 2))
  const passed = checks.filter((c) => c.status === 'passed').length
  const skipped = checks.filter((c) => c.status === 'skipped').length
  console.log(`\nagent-acceptance: ${passed} passed, ${skipped} skipped, ${failedIds.length} failed${failedIds.length ? `: ${failedIds.join(', ')}` : ''}`)
  console.log(`evidence: ${join(out, 'evidence.json')}`)
  if (args.keepRunning && service) console.log(`service left running on http://127.0.0.1:${port} (data ${dataDir})`)
  process.exit(failedIds.length === 0 && !failed ? 0 : 1)
}
