import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { DomainError, ErrorCode, openDomain } from '../src/index.ts'
import { MIGRATION_V1, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5, SCHEMA_VERSION } from '../src/schema.ts'
import { delivery, idem, issueInput, openTemp, operator, seedBasic, workerA } from './helpers.ts'

function tempDb(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'allmind-applied-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'domain.sqlite')
}

test('V5 rows migrate to V6 with applied and evaluatorRef null', (t) => {
  const databasePath = tempDb(t)
  const db = new DatabaseSync(databasePath)
  db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT;`)
  db.exec(MIGRATION_V1)
  db.prepare(`INSERT INTO schema_migrations VALUES (1, '2026-01-01T00:00:00Z')`).run()
  db.prepare(`INSERT INTO projects (id,name,kind,root_path,created_at) VALUES ('p1','Legacy','files','C:/legacy','2026-01-01')`).run()
  db.prepare(`INSERT INTO issues (id,project_id,title,description,acceptance_criteria,dispatch_mode,requester_ref,status,version,generation,created_at,updated_at)
    VALUES ('i1','p1','Old','legacy issue','[]','auto','human','accepted',3,1,'2026-01-01','2026-01-01')`).run()
  db.prepare(`INSERT INTO evaluations (id,issue_id,delivery_id,run_id,profile_id,profile_revision,score,comment,revision,active,created_at)
    VALUES ('e1','i1',NULL,'r1','prof1',1,4,'good',1,1,'2026-01-01')`).run()
  // A git project whose accepted delivery was applied through a legacy application row.
  db.prepare(`INSERT INTO projects (id,name,kind,root_path,created_at) VALUES ('p2','Legacy git','git','C:/legacy-git','2026-01-01')`).run()
  db.prepare(`INSERT INTO issues (id,project_id,title,description,acceptance_criteria,dispatch_mode,requester_ref,status,version,generation,accepted_delivery_id,created_at,updated_at)
    VALUES ('i2','p2','Applied','legacy','[]','auto','human','accepted',2,1,'d2','2026-01-01','2026-01-01')`).run()
  db.prepare(`INSERT INTO deliveries (id,issue_id,run_id,profile_id,profile_revision,summary,final_response,files,evidence,manifest_sha256,created_at)
    VALUES ('d2','i2','r2','prof1',1,'done','done','[{"path":"a.txt","kind":"modified"}]','[]','sha2','2026-01-01')`).run()
  db.prepare(`INSERT INTO applications (id,project_id,issue_id,delivery_id,status,result_target,created_at,updated_at)
    VALUES ('app2','p2','i2','d2','applied','abc123sha','2026-01-01','2026-02-02T02:02:02Z')`).run()
  db.prepare(`INSERT INTO issues (id,project_id,title,description,acceptance_criteria,dispatch_mode,requester_ref,status,version,generation,created_at,updated_at)
    VALUES ('i3','p2','Dependent','legacy','[]','auto','human','blocked',1,1,'2026-01-02','2026-01-02')`).run()
  db.prepare(`INSERT INTO issue_dependencies (issue_id, depends_on) VALUES ('i3','i2')`).run()
  // An accepted issue whose only application failed keeps applied = null.
  db.prepare(`INSERT INTO issues (id,project_id,title,description,acceptance_criteria,dispatch_mode,requester_ref,status,version,generation,accepted_delivery_id,created_at,updated_at)
    VALUES ('i4','p2','Failed app','legacy','[]','auto','human','accepted',2,1,'d4','2026-01-01','2026-01-01')`).run()
  db.prepare(`INSERT INTO deliveries (id,issue_id,run_id,profile_id,profile_revision,summary,final_response,files,evidence,manifest_sha256,created_at)
    VALUES ('d4','i4','r4','prof1',1,'done','done','[{"path":"b.txt","kind":"modified"}]','[]','sha4','2026-01-01')`).run()
  db.prepare(`INSERT INTO applications (id,project_id,issue_id,delivery_id,status,result_target,created_at,updated_at)
    VALUES ('app4','p2','i4','d4','failed','def456sha','2026-01-01','2026-02-03T03:03:03Z')`).run()
  // A files project records the marker without a revision.
  db.prepare(`INSERT INTO issues (id,project_id,title,description,acceptance_criteria,dispatch_mode,requester_ref,status,version,generation,accepted_delivery_id,created_at,updated_at)
    VALUES ('i5','p1','Files applied','legacy','[]','auto','human','accepted',2,1,'d5','2026-01-01','2026-01-01')`).run()
  db.prepare(`INSERT INTO deliveries (id,issue_id,run_id,profile_id,profile_revision,summary,final_response,files,evidence,manifest_sha256,created_at)
    VALUES ('d5','i5','r5','prof1',1,'done','done','[{"path":"c.txt","kind":"modified"}]','[]','sha5','2026-01-01')`).run()
  db.prepare(`INSERT INTO applications (id,project_id,issue_id,delivery_id,status,result_target,created_at,updated_at)
    VALUES ('app5','p1','i5','d5','applied','zzz-not-a-rev','2026-01-01','2026-02-04T04:04:04Z')`).run()
  for (const [index, migration] of [MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5].entries()) {
    db.exec(migration)
    db.prepare(`INSERT INTO schema_migrations VALUES (?, ?)`).run(index + 2, '2026-01-01T00:00:00Z')
  }
  db.close()
  const domain = openDomain({ databasePath, recoverInterrupted: false })
  try {
    assert.equal(domain.schemaVersion(), SCHEMA_VERSION)
    const issue = domain.getIssue('i1')
    assert.equal(issue.applied, null)
    assert.equal(domain.listEvaluations('i1')[0]?.evaluatorRef, null)
    assert.deepEqual(domain.getIssue('i2').applied, { at: '2026-02-02T02:02:02Z', revision: 'abc123sha' })
    assert.equal(domain.getIssue('i4').applied, null)
    assert.deepEqual(domain.getIssue('i5').applied, { at: '2026-02-04T04:04:04Z', revision: null })
  } finally {
    domain.close()
  }
})

test('markApplied only applies to accepted issues; queued and awaiting reject', (t) => {
  const { domain } = openTemp(t)
  const { profile, issue } = seedBasic(domain)
  assert.throws(
    () => domain.markApplied(operator, issue.id, null, issue.version),
    (error: unknown) => error instanceof DomainError && error.code === ErrorCode.conflict,
  )
  const claim = domain.claimReadyIssue(workerA, { profileId: profile.id })!
  const delivered = domain.completeRun(workerA, claim.run.id, claim.generation, delivery())
  const awaiting = domain.getIssue(issue.id)
  assert.throws(
    () => domain.markApplied(operator, issue.id, null, awaiting.version),
    (error: unknown) => error instanceof DomainError && error.code === ErrorCode.conflict,
  )
  const accepted = domain.acceptIssue(operator, issue.id, delivered.id, awaiting.version)
  const marked = domain.markApplied(operator, issue.id, null, accepted.version)
  assert.ok(marked.applied)
  assert.equal(marked.applied?.revision, null)
})

test('rework of an accepted applied issue clears applied and re-blocks dependents', (t) => {
  const { domain } = openTemp(t)
  const { project, profile, issue: dep } = seedBasic(domain, 'Dep')
  const child = domain.createIssue(operator,
    { ...issueInput(project.id, profile.id, 'Child'), dependsOn: [dep.id] }, idem({ title: 'Child' }))
  const claim = domain.claimReadyIssue(workerA, { profileId: profile.id })!
  const delivered = domain.completeRun(workerA, claim.run.id, claim.generation, delivery())
  const accepted = domain.acceptIssue(operator, dep.id, delivered.id, domain.getIssue(dep.id).version)
  domain.markApplied(operator, dep.id, 'sha-1', accepted.version)
  assert.equal(domain.getIssue(child.id).status, 'queued')
  const reworked = domain.reworkIssue(operator, dep.id, delivered.id, 'needs changes', domain.getIssue(dep.id).version)
  assert.equal(reworked.applied, null)
  assert.equal(domain.getIssue(child.id).status, 'blocked')
})

test('evaluateIssue records the evaluator ref', (t) => {
  const { domain } = openTemp(t)
  const { profile, issue } = seedBasic(domain)
  const claim = domain.claimReadyIssue(workerA, { profileId: profile.id })!
  const delivered = domain.completeRun(workerA, claim.run.id, claim.generation, delivery())
  const accepted = domain.acceptIssue(operator, issue.id, delivered.id, domain.getIssue(issue.id).version)
  const evaluation = domain.evaluateIssue(operator, issue.id, {
    runId: claim.run.id,
    deliveryId: delivered.id,
    score: 4,
    comment: 'solid',
    expectedIssueVersion: accepted.version,
  }, idem({ evaluate: issue.id }))
  assert.equal(evaluation.evaluatorRef, operator.id)
  assert.equal(domain.listEvaluations(issue.id)[0]?.evaluatorRef, operator.id)
})

test('startup refuses legacy applications that may have left a half-written target', (t) => {
  for (const status of ['applying', 'recovery_required']) {
    const { domain, databasePath } = openTemp(t, false)
    domain.close()
    const raw = new DatabaseSync(databasePath)
    raw.prepare(`INSERT INTO applications (id,project_id,issue_id,delivery_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run(`app-${status}`, 'p-ghost', 'i-ghost', 'd-ghost', status, '2026-01-01', '2026-01-01')
    raw.close()
    assert.throws(
      () => openDomain({ databasePath, recoverInterrupted: true }),
      (error: unknown) => error instanceof DomainError && error.code === ErrorCode.conflict
        && /half-written/i.test(error.message),
      status,
    )
  }
})

test('startup ignores legacy applications in terminal statuses', (t) => {
  const { domain, databasePath } = openTemp(t, false)
  domain.close()
  const raw = new DatabaseSync(databasePath)
  for (const status of ['applied', 'failed', 'queued', 'integrating', 'ready', 'conflict']) {
    raw.prepare(`INSERT INTO applications (id,project_id,issue_id,delivery_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run(`app-${status}`, 'p-ghost', 'i-ghost', 'd-ghost', status, '2026-01-01', '2026-01-01')
  }
  raw.close()
  const reopened = openDomain({ databasePath, recoverInterrupted: true })
  try {
    assert.equal(reopened.schemaVersion(), SCHEMA_VERSION)
  } finally {
    reopened.close()
  }
})

test('refused upgrades preserve the legacy schema so the old version can recover', (t) => {
  const migrations = [MIGRATION_V1, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5]
  for (const version of [1, 5]) for (const status of ['applying', 'recovery_required']) {
    const databasePath = tempDb(t)
    const legacy = new DatabaseSync(databasePath)
    legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT')
    for (const [index, migration] of migrations.slice(0, version).entries()) {
      legacy.exec(migration)
      legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(index + 1, '2026-01-01')
    }
    legacy.prepare('INSERT INTO applications (id,project_id,issue_id,delivery_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
      .run('unsafe', 'p', 'i', 'd', status, '2026-01-01', '2026-01-01')
    legacy.close()

    assert.throws(() => openDomain({ databasePath }), /half-written/i)
    const preserved = new DatabaseSync(databasePath)
    try {
      assert.equal(preserved.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version, version)
      assert.equal(preserved.prepare('SELECT status FROM applications WHERE id = ?').get('unsafe')?.status, status)
      assert.equal(preserved.prepare('PRAGMA table_info(issues)').all().some((column) => column.name === 'applied_at'), false)
      // Simulate the old version resolving its application before trying the upgrade again.
      preserved.prepare('UPDATE applications SET status = ? WHERE id = ?').run('failed', 'unsafe')
    } finally { preserved.close() }
    const recovered = openDomain({ databasePath, recoverInterrupted: false })
    try { assert.equal(recovered.schemaVersion(), SCHEMA_VERSION) } finally { recovered.close() }
  }
})
