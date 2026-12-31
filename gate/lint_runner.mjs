/** Lint gate — delegated to versioned dsh-plugin-gate-kit. */
import { join } from 'node:path'
import { runLintGate } from 'dsh-plugin-gate-kit'
import { REPORTS_DIR, ROOT } from './lib.mjs'

const result = await runLintGate({
  root: ROOT,
  baselineFile: join(ROOT, 'gate', 'lint_baseline.json'),
  reportFile: join(REPORTS_DIR, 'eslint.json'),
  targets: ['.'],
})
if (!result.ok) process.exit(1)
