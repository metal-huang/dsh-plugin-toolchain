/** Duplication gate — delegated to versioned dsh-plugin-gate-kit. */
import { join } from 'node:path'
import { runDupGate } from 'dsh-plugin-gate-kit'
import { ROOT } from './lib.mjs'

const result = runDupGate({
  root: ROOT,
  baselineFile: join(ROOT, 'gate', 'dup_baseline.json'),
  scanRoots: ['packages', 'gate'],
  minTokens: 50,
  ignore: ['**/*.md'],
  runPreflight: true,
})
if (!result.ok) process.exit(1)
