import { spawn } from 'node:child_process'
import { openInheritedControlChannel } from '@deepseek-ai/dsh-subprocess/control'

// fd 7 belongs only to this supervisor-owned wrapper. The CLI inherits the
// three normal streams and cannot forge the root-process lifecycle receipt.
const control = openInheritedControlChannel()
control.on('error', () => process.exit(1))
const [program, ...args] = process.argv.slice(2)
if (!program) throw new Error('Missing CLI child argv')
const child = spawn(program, args, { stdio: ['inherit', 'inherit', 'inherit'], windowsHide: true })
let finished = false
const finish = (record: object, code: number) => {
  if (finished) return
  finished = true
  control.end(JSON.stringify(record) + '\n', () => process.exit(code))
}
child.once('spawn', () => control.write(JSON.stringify({ type: 'started', pid: child.pid }) + '\n'))
child.once('error', error => finish({ type: 'spawn_failure', message: error.message }, 1))
child.once('exit', (exitCode, signal) => finish({ type: 'root_exit', exitCode, signal }, exitCode ?? 1))
