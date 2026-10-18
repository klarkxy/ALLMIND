import { open, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { HarnessDefinition } from '@allmind/contracts'
import type { CliProgramSource, RunSpec } from '../types.ts'
import { preserveModelCredentialEnv, stripWorkerCredentialEnv } from '../worker-env.ts'

function command(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.length || value.some(v => typeof v !== 'string' || !v || v.includes('\0'))) {
    throw new Error('CLI command must be a nonempty argv array')
  }
  return value as string[]
}

async function present(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile() } catch { return false }
}

async function windowsNativeFile(path: string): Promise<boolean> {
  if (/\.exe$/i.test(path)) return true
  // npm also publishes extensionless POSIX shell shims. Windows spawn cannot
  // execute those; retain extensionless native programs only when they have an
  // executable header, without reading the rest of the binary.
  const file = await open(path, 'r')
  try {
    const header = Buffer.alloc(2)
    const result = await file.read(header, 0, 2, 0)
    return result.bytesRead === 2 && header[0] === 0x4d && header[1] === 0x5a
  } finally { await file.close() }
}

export interface ResolvedCliProgram {
  /** Full launch argv, program prefix plus harness arguments. */
  argv: string[]
  /** The argv prefix that launches the program without harness arguments. */
  programArgv: string[]
  /** The file found on disk: the exe, or the resolved .cmd shim / script entry. */
  path: string
  source: CliProgramSource
}

/** Resolve executables without invoking a shell or evaluating user wrappers. */
export async function resolveCliProgram(harness: HarnessDefinition, spec: Pick<RunSpec, 'command' | 'harnessConfig'>): Promise<ResolvedCliProgram> {
  const configured = command(spec.command ?? spec.harnessConfig?.command)
  const isDefault = configured !== undefined && JSON.stringify(configured) === JSON.stringify(harness.command)
  const candidates: ReadonlyArray<{ argv: readonly string[]; source: CliProgramSource }> = configured && !isDefault
    ? [{ argv: configured, source: 'configured' }]
    : [{ argv: harness.command, source: 'default' },
      ...(harness.fallbackCommands ?? []).map((argv) => ({ argv, source: 'fallback' as const }))]
  // A configured argv is opaque: harness and program arguments cannot be told
  // apart, so the whole argv launches the program. Harness candidates keep
  // their declared argument tail for Runs but not for a bare --version.
  const programArgv = (prefix: string[], args: string[], source: CliProgramSource): string[] =>
    source === 'configured' ? [...prefix, ...args] : [...prefix]
  const home = homedir()
  const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
  const extra = [join(home, '.grok', 'bin'), join(home, '.kimi-code', 'bin'),
    join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm'),
    join(local, 'cursor-agent'), join(local, 'Programs', 'cursor-agent'), join(home, '.local', 'bin'),
    join(local, 'Devin', 'bin'), join(local, 'devin', 'cli', 'bin'), join(local, 'agy', 'bin'), join(local, 'Antigravity', 'bin')]
  const pinned: string[] = []
  if (harness.agent === 'codex' && (!configured || isDefault)) {
    if (process.env.CODEX_CLI_PATH) pinned.push(process.env.CODEX_CLI_PATH)
    const root = join(local, 'OpenAI', 'Codex', 'bin')
    try {
      const paths = (await readdir(root, { withFileTypes: true })).map(entry => entry.isDirectory()
        ? join(root, entry.name, process.platform === 'win32' ? 'codex.exe' : 'codex') : join(root, entry.name))
      const entries = await Promise.all(paths.map(async path => ({ path, info: await stat(path).catch(() => undefined) })))
      pinned.push(...entries.filter(e => e.info?.isFile() && /[/\\]codex(?:\.exe)?$/i.test(e.path))
        .sort((a, b) => b.info!.mtimeMs - a.info!.mtimeMs).map(e => e.path))
    } catch { /* No installed Desktop binary; PATH is still a valid discovery source. */ }
  }
  for (const entry of [...pinned.map((path) => ({ argv: [path] as readonly string[], source: 'pinned' as const })), ...candidates]) {
    const [program, ...args] = entry.argv
    const programSource = entry.source
    if (!program) continue
    const dirs = [...(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':'), ...extra]
    const paths = isAbsolute(program) || program.includes('/') || program.includes('\\')
      ? [resolve(program)] : dirs.filter(Boolean).flatMap(dir => process.platform === 'win32'
        ? (/\.(?:exe|cmd|bat)$/i.test(program) ? [''] : ['.exe', '.cmd', '.bat', '']).map(ext => join(dir, program + ext)) : [join(dir, program)])
    for (const path of paths) {
      if (!await present(path)) continue
      if (/\.(?:cmd|bat)$/i.test(path)) {
        // npm's generated shim carries a literal JS or native entrypoint.
        // Resolve that target directly; never execute cmd.exe.
        const source = await readFile(path, 'utf8')
        const match = source.match(/"%dp0%\\([^"\r\n]+\.(?:c?js|mjs))"/i)
        if (!match) {
          const native = source.match(/"%dp0%\\([^"\r\n]+\.exe)"\s+%\*/i)
          if (native) {
            const entry = resolve(dirname(path), native[1]!.replaceAll('\\', '/'))
            if (await present(entry)) {
              return { argv: [entry, ...args], programArgv: programArgv([entry], args, programSource), path: entry, source: programSource }
            }
            continue
          }
          // Cursor's public Windows launcher selects a bundled node/index.js
          // under versions. Resolve those files directly, without PowerShell.
          if (harness.agent !== 'cursor' || !source.includes('"%SCRIPT_DIR%\\cursor-agent.ps1"')) continue
          const base = dirname(path)
          const dirs = [base]
          try {
            dirs.push(...(await readdir(join(base, 'versions'), { withFileTypes: true }))
              .filter(e => e.isDirectory() && /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/i.test(e.name))
              .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))
              .map(e => join(base, 'versions', e.name)))
          } catch { /* No installed version directories. */ }
          for (const dir of dirs) if (await present(join(dir, 'node.exe')) && await present(join(dir, 'index.js'))) {
            const prefix = [join(dir, 'node.exe'), join(dir, 'index.js')]
            return { argv: [...prefix, ...args], programArgv: programArgv(prefix, args, programSource), path: join(dir, 'index.js'), source: programSource }
          }
          continue
        }
        const entry = resolve(dirname(path), match[1]!.replaceAll('\\', '/'))
        if (!await present(entry)) continue
        const prefix = [process.execPath, entry]
        return { argv: [...prefix, ...args], programArgv: programArgv(prefix, args, programSource), path: entry, source: programSource }
      }
      if (process.platform === 'win32' && !await windowsNativeFile(path)) continue
      return { argv: [path, ...args], programArgv: programArgv([path], args, programSource), path, source: programSource }
    }
  }
  throw new Error(`${harness.name} CLI command is unavailable; install and authenticate it locally or configure command argv`)
}

/** Resolve executables without invoking a shell or evaluating user wrappers. */
export async function resolveCliCommand(harness: HarnessDefinition, spec: Pick<RunSpec, 'command' | 'harnessConfig'>): Promise<string[]> {
  return (await resolveCliProgram(harness, spec)).argv
}

/** CLI login directories stay with the host; only per-run temporary files are redirected. */
export function cliEnv(spec: RunSpec, temp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...spec.env }
  for (const key of Object.keys(process.env)) {
    if (/^DSH_/i.test(key)) env[key] = undefined
  }
  env.DSH_HOME = undefined
  env.TEMP = temp
  env.TMP = temp
  env.TMPDIR = temp
  // ZCode otherwise defaults to persistent bypass. Request approval at startup.
  env.ZCODE_ACP_MODE = 'default'
  if (spec.harnessId === 'kimi-acp') env.KIMI_CODE_HOME = process.env.KIMI_CODE_HOME ?? join(homedir(), '.kimi-code')
  // The subprocess base drops KEY/TOKEN/PASSWORD/SECRET. Re-state the model
  // allowlist explicitly; spec.env overrides and tombstones stay as written.
  preserveModelCredentialEnv(env)
  return stripWorkerCredentialEnv(env)
}
