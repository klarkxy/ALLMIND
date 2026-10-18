import { AllmindApplication } from '../src/application.ts'

try {
  const app = await AllmindApplication.open(process.argv[2])
  process.stdout.write('acquired\n')
  await app.close()
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 42
}
