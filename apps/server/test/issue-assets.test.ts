import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { test } from 'node:test'
import type { Issue, Profile, Project } from '@lachesis/contracts'
import type { DshAcpExecutor, PermissionAnswer, RunEvent, RunHandle, RunSpec } from '@lachesis/plugin-runtime-dsh'
import { AgentTools } from '../src/agent.ts'
import { LachesisApplication } from '../src/application.ts'

const browser = { kind: 'browser' as const, id: 'test-operator', projectIds: null, permissions: null }
const agent = { kind: 'agent' as const, id: 'local-agent', projectIds: null, permissions: null }

const code = (error: unknown) => (error as { code?: string }).code

/** Records the prompt and what .lachesis-refs/ contained when send() ran. */
class RefsWorker implements DshAcpExecutor {
  readonly prompts: string[] = []
  readonly specs: RunSpec[] = []
  readonly refsAtSend: string[][] = []
  constructor(private readonly writeIntoRefs = false) {}
  executionPolicySupport() { return { supported: true, diagnostic: null } }
  async checkReadiness() { return { ready: true, code: null, diagnostic: null } }
  async start(spec: RunSpec): Promise<RunHandle> {
    this.specs.push(spec)
    const runId = randomUUID()
    const prompts = this.prompts
    const refsAtSend = this.refsAtSend
    const writeIntoRefs = this.writeIntoRefs
    return {
      runId, sessionId: `session-${runId}`, state: 'ready', deliveryStatus: 'pending_acceptance',
      route: undefined, processFacts: undefined,
      events: (async function* () { /* no events */ })(),
      async send(prompt: string) {
        prompts.push(prompt)
        const refs = join(spec.cwd, '.lachesis-refs')
        refsAtSend.push(await readdir(refs).catch(() => []))
        if (writeIntoRefs) await writeFile(join(refs, 'worker-wrote.txt'), 'edited by worker\n')
        await writeFile(join(spec.cwd, 'result.txt'), 'done\n')
        return { stopReason: 'end_turn' as const, promptEnded: true as const }
      },
      async answerPermission() {}, async cancel() {}, async close() {},
      done: Promise.resolve({ state: 'closed', deliveryStatus: 'pending_acceptance',
        stopReason: 'end_turn', exitCode: 0, signal: null, rangeExited: true }),
    }
  }
  async closeAll() {}
}

const OPTIONS = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
]

/** Emits one scripted permission event, then gates send on its answer. */
class PermissionWorker implements DshAcpExecutor {
  readonly answers: Array<{ requestId: string; answer: PermissionAnswer }> = []
  constructor(private readonly event: () => Partial<Extract<RunEvent, { type: 'permission' }>>) {}
  executionPolicySupport() { return { supported: true, diagnostic: null } }
  async checkReadiness() { return { ready: true, code: null, diagnostic: null } }
  async start(): Promise<RunHandle> {
    const answers = this.answers
    const fields = this.event()
    let release: (() => void) | null = null
    const gate = new Promise<void>((done) => { release = done })
    return {
      runId: 'controlled', sessionId: 'session', state: 'ready', deliveryStatus: 'none', processFacts: undefined,
      route: undefined,
      events: (async function* () {
        yield { type: 'permission' as const, requestId: 'perm-1', sessionId: 'session',
          toolCallId: 'tool-1', options: OPTIONS, ...fields }
      })(),
      async send() { await gate; return { stopReason: 'end_turn' as const, promptEnded: true as const } },
      async answerPermission(requestId: string, answer: PermissionAnswer) { answers.push({ requestId, answer }); release?.() },
      async cancel() {}, async close() {},
      done: Promise.resolve({ state: 'closed', deliveryStatus: 'pending_acceptance',
        stopReason: 'end_turn', exitCode: 0, signal: null, rangeExited: true }),
    }
  }
  async closeAll() {}
}

async function setup(runtime: DshAcpExecutor, projectFiles?: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'lachesis-assets-'))
  const target = join(root, 'target')
  await mkdir(target)
  if (projectFiles) await projectFiles(target)
  const app = await LachesisApplication.open(join(root, 'data'), runtime)
  const tools = new AgentTools(app)
  const invoke = (operation: string, input: Record<string, unknown>, key: string | null = null) =>
    app.invoke(operation, input, { actor: browser, idempotencyKey: key })
  const project = await invoke('project.create', { name: 'Assets', kind: 'files', rootPath: target }) as Project
  const profile = await invoke('profile.create', { name: 'Builder', avatarPresetId: 'default',
    providerRef: 'fake', modelId: 'fake-model', reasoningEffort: null }) as Profile
  const createIssue = (input: Record<string, unknown>) => invoke('issue.create', {
    projectId: project.id, title: 'Asset work', description: 'Do it', acceptanceCriteria: [],
    dispatch: { mode: 'require', profileId: profile.id }, requesterRef: 'test', ...input }, randomUUID()) as Promise<Issue>
  const waitFor = async (predicate: () => boolean, what: string, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
  }
  const close = async () => { await app.close(); await rm(root, { recursive: true, force: true }) }
  return { app, tools, invoke, project, profile, createIssue, waitFor, target, root, close }
}

test('dispatch stores realpaths for directory and file references', async () => {
  const s = await setup(new RefsWorker())
  try {
    const refDir = join(s.root, 'refdir')
    await mkdir(refDir)
    const refFile = join(refDir, 'spec.txt')
    await writeFile(refFile, 'spec\n')
    const result = await s.tools.call('dispatch', {
      requestId: randomUUID(), project: s.target, title: 'Refs', description: 'Read refs',
      references: [refDir, refFile, refDir],
      attachments: [{ name: 'notes.md', content: 'hello' }],
    }, agent) as { issueId: string }
    const issue = s.app.domain.getIssue(result.issueId)
    assert.deepEqual(issue.references, [await realpath(refDir), await realpath(refFile)])
    assert.deepEqual(issue.attachments, [
      { name: 'notes.md', size: 5, sha256: createHash('sha256').update('hello').digest('hex') },
    ])
  } finally { await s.close() }
})

test('references overlapping the data root or a filesystem root are invalid_reference', async () => {
  const s = await setup(new RefsWorker())
  try {
    assert.equal(await s.createIssue({ references: [s.app.dataRoot] }).then(() => null, code), 'invalid_reference')
    const inside = join(s.app.dataRoot, 'lachesis.sqlite')
    assert.equal(await s.createIssue({ references: [inside] }).then(() => null, code), 'invalid_reference')
    assert.equal(await s.createIssue({ references: [parse(s.root).root] }).then(() => null, code), 'invalid_reference')
    assert.equal(await s.createIssue({ references: [join(s.root, 'missing')] }).then(() => null, code), 'invalid_reference')
    assert.equal(await s.createIssue({ references: ['relative/path'] }).then(() => null, code), 'invalid_reference')
  } finally { await s.close() }
})

test('attachments via content and sourcePath store metadata with a correct sha256', async () => {
  const s = await setup(new RefsWorker())
  try {
    const source = join(s.root, 'source.bin')
    const payload = Buffer.from([0, 1, 2, 3, 255])
    await writeFile(source, payload)
    const issue = await s.createIssue({
      attachments: [
        { name: 'docs/readme.md', content: 'inline text' },
        { name: 'blob.bin', sourcePath: source },
      ],
    })
    assert.deepEqual(issue.attachments, [
      { name: 'docs/readme.md', size: 11, sha256: createHash('sha256').update('inline text').digest('hex') },
      { name: 'blob.bin', size: 5, sha256: createHash('sha256').update(payload).digest('hex') },
    ])
    const detail = await s.invoke('issue.get', { issueId: issue.id }) as { issue: Issue }
    assert.equal(detail.issue.attachments?.length, 2)
    const bytes = s.app.domain.issueAttachmentBytes(issue.id)
    assert.equal(bytes[0]!.name, 'docs/readme.md')
    assert.equal(Buffer.from(bytes[0]!.bytes).toString(), 'inline text')
    assert.deepEqual([...bytes[1]!.bytes], [...payload])
  } finally { await s.close() }
})

test('invalid attachment names and payload shapes are invalid_attachment', async () => {
  const s = await setup(new RefsWorker())
  try {
    const source = join(s.root, 'source.txt')
    await writeFile(source, 'x')
    const cases: Record<string, unknown>[][] = [
      [{ name: '../x', content: 'a' }],
      [{ name: 'C:/x', content: 'a' }],
      [{ name: 'a/./b', content: 'a' }],
      [{ name: 'a//b', content: 'a' }],
      [{ name: 'a/b..', content: 'a' }],
      [{ name: 'trailing /x', content: 'a' }],
      [{ name: 'a:b', content: 'a' }],
      [{ name: 'A.TXT', content: 'a' }, { name: 'a.txt', content: 'b' }],
      [{ name: 'both.txt', content: 'a', sourcePath: source }],
      [{ name: 'neither.txt' }],
      [{ name: 'huge.txt', content: 'x'.repeat(1_048_577) }],
      [{ name: '.context/access.json', content: 'reserved' }],
      [{ name: '.CONTEXT/nested/file.txt', content: 'reserved on Windows too' }],
      [{ name: 'inside-data.txt', sourcePath: join(s.app.dataRoot, 'lachesis.sqlite') }],
    ]
    for (const attachments of cases) {
      assert.equal(await s.createIssue({ attachments }).then(() => null, code),
        'invalid_attachment', JSON.stringify(attachments))
    }
    const total = Array.from({ length: 9 }, (_, index) => ({ name: `f${index}.bin`, content: 'x'.repeat(1_048_576) }))
    assert.equal(await s.createIssue({ attachments: total }).then(() => null, code), 'invalid_attachment')
    const tooMany = Array.from({ length: 51 }, (_, index) => ({ name: `n${index}.txt`, content: 'x' }))
    assert.equal(await s.createIssue({ attachments: tooMany }).then(() => null, code), 'invalid_attachment')
  } finally { await s.close() }
})

test('attachments materialize under .lachesis-refs and the prompt names references and attachments', { timeout: 30_000 }, async () => {
  const worker = new RefsWorker()
  const s = await setup(worker)
  try {
    const refDir = join(s.root, 'refdir')
    await mkdir(refDir)
    const reference = await realpath(refDir)
    s.app.start()
    const issue = await s.createIssue({
      references: [refDir],
      attachments: [
        { name: 'nested/notes.md', content: 'note body' },
        { name: 'spec.txt', content: 'spec body' },
      ],
    })
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    const cwd = worker.specs[0]!.cwd
    assert.equal(await readFile(join(cwd, '.lachesis-refs', 'nested', 'notes.md'), 'utf8'), 'note body')
    assert.equal(await readFile(join(cwd, '.lachesis-refs', 'spec.txt'), 'utf8'), 'spec body')
    const prompt = worker.prompts[0]!
    assert.match(prompt, /Read-only reference paths \(read as needed; never modify\):/)
    assert.ok(prompt.includes(reference), 'prompt contains the canonical reference path')
    assert.match(prompt, /Attachments are copies under \.lachesis-refs\/ in the workspace and are not part of the delivery:/)
    assert.ok(prompt.includes('nested/notes.md') && prompt.includes('spec.txt'))
  } finally { await s.close() }
})

test('worker writes into .lachesis-refs never enter the delivery, and a rework re-materializes attachments', { timeout: 40_000 }, async () => {
  const worker = new RefsWorker(true)
  const s = await setup(worker)
  try {
    s.app.start()
    const issue = await s.createIssue({ attachments: [{ name: 'notes.md', content: 'keep me' }] })
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    const first = s.app.domain.getIssueDetail(issue.id)
    assert.deepEqual(worker.refsAtSend[0], ['.context', 'notes.md'])
    assert.ok(first.deliveries[0]!.files.every((file) => !file.path.startsWith('.lachesis-refs')),
      'no .lachesis-refs path may appear in the delivery manifest')
    // A rework run re-materializes the same attachments from stored bytes.
    const reworked = await s.invoke('issue.rework', { issueId: issue.id, deliveryId: first.deliveries[0]!.id,
      instructions: 'Try again', expectedIssueVersion: first.issue.version }, randomUUID()) as Issue
    assert.equal(reworked.status, 'queued')
    await s.waitFor(() => s.app.domain.getIssueDetail(issue.id).runs.length >= 2
      && s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'rework review')
    assert.deepEqual(worker.refsAtSend[1], ['.context', 'notes.md'], 'rework run sees a fresh handoff and the attachment again')
    const second = s.app.domain.getIssueDetail(issue.id)
    assert.ok(second.deliveries[1]!.files.every((file) => !file.path.startsWith('.lachesis-refs')))
  } finally { await s.close() }
})

test('a project that already contains .lachesis-refs still runs; the reserved dir shows attachments and generated context', { timeout: 40_000 }, async () => {
  const worker = new RefsWorker()
  const s = await setup(worker, async (target) => {
    await mkdir(join(target, '.lachesis-refs'), { recursive: true })
    await writeFile(join(target, '.lachesis-refs', 'planted.txt'), 'project content\n')
  })
  try {
    s.app.start()
    // With attachments the worker sees only the stored copies — the project's
    // own .lachesis-refs content never enters the prepared workspace.
    const withAttachments = await s.createIssue({ attachments: [{ name: 'notes.md', content: 'x' }] })
    await s.waitFor(() => s.app.domain.getIssue(withAttachments.id).status === 'awaiting_review', 'review')
    assert.deepEqual(worker.refsAtSend[0], ['.context', 'notes.md'])
    const first = s.app.domain.getIssueDetail(withAttachments.id)
    assert.ok(first.deliveries[0]!.files.every((file) => !file.path.startsWith('.lachesis-refs')))
    // Without attachments the run is unaffected entirely.
    const plain = await s.createIssue({})
    await s.waitFor(() => s.app.domain.getIssue(plain.id).status === 'awaiting_review', 'plain review')
    assert.deepEqual(worker.refsAtSend[1], ['.context'])
  } finally { await s.close() }
})

test('a read on a reference path is answered allow_once without a question', { timeout: 30_000 }, async () => {
  let location = ''
  const reader = new PermissionWorker(() => ({ toolKind: 'read', title: 'read ref', locations: [location] }))
  const s = await setup(reader)
  try {
    const refDir = join(s.root, 'refdir')
    await mkdir(refDir)
    const refFile = join(refDir, 'spec.txt')
    await writeFile(refFile, 'spec\n')
    location = await realpath(refFile)
    s.app.start()
    const issue = await s.createIssue({ references: [refFile] })
    await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
    assert.deepEqual(reader.answers, [{ requestId: 'perm-1', answer: { optionId: 'allow' } }])
    const detail = s.app.domain.getIssueDetail(issue.id)
    const decision = s.app.domain.listEvents({ runId: detail.runs[0]!.id }).items
      .find((event) => event.type === 'run.permission_decision')
    assert.equal((decision!.data as { decision: string }).decision, 'allow')
    assert.equal(detail.questions.length, 0)
  } finally { await s.close() }
})

test('a read on a non-reference outside path is denied', { timeout: 30_000 }, async () => {
  const outside = await mkdtemp(join(tmpdir(), 'lachesis-outside-'))
  try {
    const other = join(outside, 'other.txt')
    await writeFile(other, 'other\n')
    const reader = new PermissionWorker(() => ({ toolKind: 'read', title: 'read elsewhere', locations: [other] }))
    const s = await setup(reader)
    try {
      const refDir = join(s.root, 'refdir')
      await mkdir(refDir)
      s.app.start()
      const issue = await s.createIssue({ references: [refDir] })
      await s.waitFor(() => s.app.domain.getIssue(issue.id).status === 'awaiting_review', 'review')
      assert.deepEqual(reader.answers, [{ requestId: 'perm-1', answer: { optionId: 'deny' } }])
    } finally { await s.close() }
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})
