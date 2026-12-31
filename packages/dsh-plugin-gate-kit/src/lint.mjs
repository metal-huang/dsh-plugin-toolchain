// @ts-check
/**
 * ESLint quality-gate runner: errors block, warnings ratchet against a JSON baseline.
 * Dynamically loads `eslint` from the target repo's `node_modules`.
 */

import {
  createLogger,
  importRepoPackage,
  readBaseline,
  readRepoPackageVersion,
  relPath,
  resolveFrom,
  writeJsonFile,
} from './shared.mjs'

/**
 * Summarize raw ESLint results into counts and per-file rows.
 * @param {string} root
 * @param {Array<any>} results
 */
function summarizeResults(root, results) {
  let errors = 0
  let warnings = 0
  const files = []
  for (const result of results) {
    if (result.errorCount === 0 && result.warningCount === 0) continue
    errors += result.errorCount
    warnings += result.warningCount
    files.push({
      file: relPath(root, result.filePath),
      errors: result.errorCount,
      warnings: result.warningCount,
      messages: result.messages.map((/** @type {any} */ m) => ({
        line: m.line,
        rule: m.ruleId,
        severity: m.severity === 2 ? 'error' : 'warn',
        message: m.message,
      })),
    })
  }
  return { errors, warnings, files }
}

/**
 * Run ESLint from the target repository and return raw + summarized measurements.
 *
 * @param {{ root?: string, targets?: string[] }} [options]
 */
export async function measureLint({ root = process.cwd(), targets = ['.'] } = {}) {
  const mod = await importRepoPackage(root, 'eslint')
  const ESLint = mod.ESLint ?? mod.default?.ESLint
  if (typeof ESLint !== 'function') {
    throw new Error(`Resolved eslint from "${root}" does not export ESLint`)
  }
  const eslint = new ESLint({ cwd: root })
  const results = await eslint.lintFiles(targets)
  const { errors, warnings, files } = summarizeResults(root, results)
  const toolVersion = readRepoPackageVersion(root, 'eslint')
  return { errors, warnings, files, results, toolVersion }
}

/**
 * Print per-file findings for the lint gate.
 * @param {ReturnType<typeof createLogger>} logger
 * @param {Array<{ file: string, errors: number, warnings: number, messages: Array<any> }>} files
 */
function logFindings(logger, files) {
  logger.heading('lint')
  for (const row of files) {
    logger.log(`  ${row.file}: ${row.errors} error(s), ${row.warnings} warning(s)`)
    for (const m of row.messages) {
      if (m.severity === 'error') logger.log(`    L${m.line} ${m.rule}: ${m.message}`)
    }
  }
}

/**
 * Execute the ESLint quality gate against a warning baseline file.
 *
 * @param {{
 *   root?: string,
 *   baselineFile?: string,
 *   targets?: string[],
 *   reportFile?: string | null,
 *   silent?: boolean,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   errors: number,
 *   warnings: number,
 *   limit: number | null,
 *   files: Array<{ file: string, errors: number, warnings: number, messages: Array<any> }>,
 *   toolVersion: string | undefined,
 *   hasBaseline: boolean,
 * }>}
 */
export async function runLintGate({
  root = process.cwd(),
  baselineFile,
  targets = ['.'],
  reportFile = null,
  silent = false,
} = {}) {
  const logger = createLogger(silent)
  const resolvedBaseline = resolveFrom(root, baselineFile, ['gate', 'lint_baseline.json'])
  const baseline = readBaseline(resolvedBaseline)
  const { errors, warnings, files, results, toolVersion } = await measureLint({ root, targets })

  if (reportFile) {
    const resolvedReport = resolveFrom(root, reportFile, [])
    writeJsonFile(
      resolvedReport,
      results.map((/** @type {any} */ r) => ({ file: relPath(root, r.filePath), ...r })),
    )
  }

  logFindings(logger, files)

  if (baseline === undefined) {
    logger.log('\nno baseline yet — run ratchet tighten to create it')
    logger.log(`errors=${errors} warnings=${warnings}`)
    return {
      ok: errors === 0,
      errors,
      warnings,
      limit: null,
      files,
      toolVersion,
      hasBaseline: false,
    }
  }

  const limit = baseline.max_warnings
  logger.log(`\n  errors=${errors} (limit 0)  warnings=${warnings} (limit ${limit})`)
  if (
    baseline.tool_version !== undefined &&
    toolVersion !== undefined &&
    baseline.tool_version !== toolVersion
  ) {
    logger.log(`  note: baseline recorded eslint ${baseline.tool_version}, running ${toolVersion}`)
  }

  if (errors > 0) {
    logger.error('\nlint failed: errors must be zero')
    return { ok: false, errors, warnings, limit, files, toolVersion, hasBaseline: true }
  }
  if (warnings > limit) {
    logger.error(`\nlint failed: ${warnings} warnings exceeds the baseline of ${limit}`)
    return { ok: false, errors, warnings, limit, files, toolVersion, hasBaseline: true }
  }
  logger.log('  ok')
  return { ok: true, errors, warnings, limit, files, toolVersion, hasBaseline: true }
}
