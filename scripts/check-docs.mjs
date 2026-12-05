#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []

const entryDocs = ['README.md', 'docs/README.md', 'skills/allmind/SKILL.md']
const linkRe = /!?\[[^\]]*\]\(([^)\s]+)\)/g

for (const rel of entryDocs) {
  const full = resolve(root, rel)
  if (!existsSync(full)) {
    errors.push(`Missing expected doc: ${rel}`)
    continue
  }
  const text = readFileSync(full, 'utf8').replace(/```[\s\S]*?```/g, '')
  for (const m of text.matchAll(linkRe)) {
    const target = m[1]
    if (/^(https?:|mailto:|#)/.test(target)) continue
    const filePart = target.split('#')[0]
    if (!filePart) continue
    if (!existsSync(resolve(dirname(full), filePart))) {
      errors.push(`${rel}: broken relative link -> ${target}`)
    }
  }
}

if (errors.length > 0) {
  console.error('check-docs failed:\n' + errors.map((e) => `  - ${e}`).join('\n'))
  process.exit(1)
}
console.log(`check-docs OK (${entryDocs.length} entry docs verified)`)
