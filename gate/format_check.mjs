/** Format gate — delegated to versioned dsh-plugin-gate-kit. */
import { join } from 'node:path'
import { runFormatGate } from 'dsh-plugin-gate-kit'
import { ROOT } from './lib.mjs'

const result = await runFormatGate({
  root: ROOT,
  baselineFile: join(ROOT, 'gate', 'format_baseline.json'),
  scanRoots: ['packages', 'gate', 'scripts'],
  scanFiles: [],
})
if (!result.ok) process.exit(1)
