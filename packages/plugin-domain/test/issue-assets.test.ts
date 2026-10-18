import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openDomain } from '../src/index.ts'
import { SCHEMA_VERSION } from '../src/schema.ts'
import { idem, issueInput, openTemp, operator, profileInput, projectInput } from './helpers.ts'

test('V5 migration keeps existing issues with empty references and attachments', (t) => {
  const { domain, databasePath } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, profileInput())
  const seeded = domain.createIssue(operator, issueInput(project.id, profile.id, 'Legacy'), idem({ title: 'Legacy' }))
  domain.close()

  // Downgrade to the V4 shape; V5 only adds references_json + issue_attachments.
  const v4 = new DatabaseSync(databasePath)
  v4.exec('ALTER TABLE issues DROP COLUMN references_json')
  v4.exec('ALTER TABLE issues DROP COLUMN related_issues_json')
  v4.exec('ALTER TABLE issues DROP COLUMN applied_at')
  v4.exec('ALTER TABLE issues DROP COLUMN applied_revision')
  v4.exec('ALTER TABLE evaluations DROP COLUMN evaluator_ref')
  v4.exec('DROP TABLE issue_attachments')
  v4.exec('ALTER TABLE projects DROP COLUMN version')
  v4.exec('ALTER TABLE projects DROP COLUMN archived_at')
  v4.exec('ALTER TABLE profiles DROP COLUMN version')
  v4.prepare('DELETE FROM schema_migrations WHERE version >= ?').run(5)
  v4.close()

  const migrated = openDomain({ databasePath, recoverInterrupted: false })
  t.after(() => migrated.close())
  assert.equal(migrated.schemaVersion(), SCHEMA_VERSION)
  const issue = migrated.getIssue(seeded.id)
  assert.equal(issue.title, 'Legacy')
  assert.deepEqual(issue.references, [])
  assert.deepEqual(issue.attachments, [])
  assert.deepEqual(issue.relatedIssues, [])
})

test('issue creation stores references and attachment metadata plus bytes', (t) => {
  const { domain } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, profileInput())
  const text = new TextEncoder().encode('hello attachment')
  const binary = new Uint8Array([1, 2, 3])
  const issue = domain.createIssue(operator, {
    ...issueInput(project.id, profile.id, 'With assets'),
    references: ['C:/tmp/ref-a', 'C:/tmp/ref-b', 'C:/tmp/ref-a'],
    attachments: [
      { name: 'notes/readme.md', bytes: text },
      { name: 'data.bin', bytes: binary },
    ],
  }, idem({ title: 'With assets' }))

  const stored = domain.getIssue(issue.id)
  assert.deepEqual(stored.references, ['C:/tmp/ref-a', 'C:/tmp/ref-b'])
  assert.deepEqual(stored.attachments, [
    { name: 'notes/readme.md', size: text.length, sha256: createHash('sha256').update(text).digest('hex') },
    { name: 'data.bin', size: binary.length, sha256: createHash('sha256').update(binary).digest('hex') },
  ])

  const materialized = domain.issueAttachmentBytes(issue.id)
  assert.equal(materialized.length, 2)
  assert.equal(materialized[0].name, 'notes/readme.md')
  assert.deepEqual([...materialized[0].bytes], [...text])
  assert.deepEqual([...materialized[1].bytes], [...binary])

  // Metadata survives the detail path too; bytes are never on the Issue object.
  const detail = domain.getIssueDetail(issue.id)
  assert.equal(detail.issue.attachments?.length, 2)
  assert.equal('bytes' in (detail.issue.attachments?.[0] ?? {}), false)
})

test('a failing attachment insert rolls back the issue creation transaction', (t) => {
  const { domain } = openTemp(t)
  const project = domain.createProject(operator, projectInput())
  const profile = domain.createProfile(operator, profileInput())
  assert.throws(() => domain.createIssue(operator, {
    ...issueInput(project.id, profile.id, 'Rolled back'),
    attachments: [
      { name: 'same.txt', bytes: new Uint8Array([1]) },
      { name: 'same.txt', bytes: new Uint8Array([2]) },
    ],
  }, idem({ title: 'Rolled back' })))
  assert.equal(domain.listIssues({ projectId: project.id }).items.length, 0)
})
