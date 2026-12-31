/** Ratchet tightening — delegated to versioned dsh-plugin-gate-kit. */
import { join } from 'node:path'
import { runRatchetTighten } from 'dsh-plugin-gate-kit'
import { ROOT } from './lib.mjs'

const result = await runRatchetTighten({
  root: ROOT,
  lintBaselineFile: join(ROOT, 'gate', 'lint_baseline.json'),
  dupBaselineFile: join(ROOT, 'gate', 'dup_baseline.json'),
  formatBaselineFile: join(ROOT, 'gate', 'format_baseline.json'),
  dupScanRoots: ['packages', 'gate'],
  formatScanRoots: ['packages', 'gate', 'scripts'],
  seed: process.argv.includes('--seed'),
})
if (!result.ok) process.exit(1)
