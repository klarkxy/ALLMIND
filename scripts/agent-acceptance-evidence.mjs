import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const forms = (secret) => [...new Set([secret, JSON.stringify(secret).slice(1, -1)])]

/** Inspect service output before the evidence recorder masks anything. */
export function findSecretLeaks(value, secrets) {
  const indexed = [...secrets].map((secret, index) => ({ secret, index, forms: forms(secret) }))
  const hits = new Set()
  const visited = new WeakSet()
  const inspect = (item) => {
    if (typeof item === 'string') {
      for (const entry of indexed) {
        if (entry.secret && entry.forms.some((form) => item.includes(form))) hits.add(entry.index)
      }
      // CLI responses and previews can each contain serialized JSON. Inspect
      // decoded values so another escaping layer cannot hide the same secret.
      if (/^\s*[{["]/.test(item)) {
        let parsed
        try { parsed = JSON.parse(item) } catch { return }
        inspect(parsed)
      }
    } else if (item && typeof item === 'object' && !visited.has(item)) {
      visited.add(item)
      for (const [key, child] of Object.entries(item)) {
        inspect(key)
        inspect(child)
      }
    }
  }
  inspect(value)
  return indexed.filter((entry) => hits.has(entry.index)).map((entry) => `secret#${entry.index + 1}`)
}

export function redactEvidence(value, secrets) {
  if (typeof value === 'string') {
    let text = value
    for (const secret of secrets) {
      if (secret) for (const form of forms(secret)) text = text.split(form).join('[redacted]')
    }
    return text
  }
  if (Array.isArray(value)) return value.map((item) => redactEvidence(item, secrets))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactEvidence(item, secrets)]))
  }
  return value
}

/** Bind a dirty candidate and its built executables to reproducible file hashes. */
export async function fingerprintCandidate(root) {
  const tracked = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: root, encoding: 'utf8' })
  if (tracked.status !== 0) throw new Error('Could not enumerate candidate source files')
  const sourceFiles = {}
  for (const path of [...new Set(tracked.stdout.split('\0').filter(Boolean))].sort()) {
    sourceFiles[path] = await readFile(join(root, path)).then(digest,
      (error) => { if (error.code === 'ENOENT') return 'deleted'; throw error })
  }
  const buildFiles = {}
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) buildFiles[relative(root, full).split(sep).join('/')] = digest(await readFile(full))
    }
  }
  for (const parent of ['apps', 'packages']) {
    for (const entry of await readdir(join(root, parent), { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(root, parent, entry.name, 'dist'))
    }
  }
  const orderedBuilds = Object.fromEntries(Object.entries(buildFiles).sort(([a], [b]) => a.localeCompare(b)))
  return { sourceFiles, buildFiles: orderedBuilds,
    sha256: digest(JSON.stringify({ sourceFiles, buildFiles: orderedBuilds })) }
}
