// @ts-check
/**
 * Code-duplication gate runner powered by the target repo's `jscpd` CLI.
 * Compares exact clone count and duplicated lines against a JSON baseline;
 * percentage is reported as advisory only.
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { assertNativePlatform } from './preflight.mjs'
import { createLogger, createRepoRequire, readBaseline, resolveFrom } from './shared.mjs'

const JSCPD_SUMMARY_RE = /Found (\d+) exact clones with (\d+)\(([\d.]+)%\) duplicated lines/

const DEFAULT_DUP_OPTIONS = {
  scanRoots: ['packages', 'gate'],
  minTokens: 50,
  ignore: ['**/*.md'],
  runPreflight: true,
  silent: false,
}

/**
 * Locate `node_modules/jscpd/run-jscpd.js` in the target repo (direct or hoisted).
 * @param {string} root
 * @returns {string}
 */
function resolveJscpdRunner(root) {
  const direct = join(root, 'node_modules', 'jscpd', 'run-jscpd.js')
  if (existsSync(direct)) return direct
  try {
    return createRepoRequire(root).resolve('jscpd/run-jscpd.js')
  } catch {
    throw new Error(`Could not locate jscpd runner in "${root}/node_modules"`)
  }
}

/**
 * Normalize ignore globs into a single comma-separated jscpd flag value.
 * @param {string | string[] | undefined} ignore
 * @returns {string}
 */
function formatIgnoreArg(ignore) {
  if (typeof ignore === 'string') return ignore.trim()
  if (Array.isArray(ignore)) return ignore.filter(Boolean).join(',')
  return ''
}

/**
 * Execute jscpd in the target repo and parse the console summary.
 *
 * @param {{
 *   root?: string,
 *   scanRoots?: string[],
 *   minTokens?: number | string,
 *   ignore?: string | string[],
 *   runPreflight?: boolean,
 * }} [options]
 */
export function measureDup(options = {}) {
  const cfg = { root: process.cwd(), ...DEFAULT_DUP_OPTIONS, ...options }
  if (cfg.runPreflight) assertNativePlatform(cfg.root)

  const runner = resolveJscpdRunner(cfg.root)
  const ignoreArg = formatIgnoreArg(cfg.ignore)
  const cliArgs = [...cfg.scanRoots, '--min-tokens', String(cfg.minTokens)]
  if (ignoreArg) cliArgs.push('--ignore', ignoreArg)

  const scanArgs = ['jscpd', ...cliArgs]
  const execArgs = [runner, ...cliArgs, '--reporters', 'console', '--silent']

  let output = ''
  try {
    output = execFileSync(process.execPath, execArgs, {
      cwd: cfg.root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    const e = /** @type {{ stdout?: string, stderr?: string }} */ (err)
    output = `${e.stdout ?? ''}${e.stderr ?? ''}`
  }

  const summary = JSCPD_SUMMARY_RE.exec(output)
  if (summary === null) {
    return { parsed: false, measured: null, rawOutput: output, scanArgs }
  }
  return {
    parsed: true,
    measured: {
      clones: Number(summary[1]),
      lines: Number(summary[2]),
      percentage: Number(summary[3]),
    },
    rawOutput: output,
    scanArgs,
  }
}

/**
 * Compare measured duplication metrics against baseline and log results.
 * @param {{ clones: number, lines: number, percentage: number }} measured
 * @param {{ clones: number, lines: number, percentage: number }} baseline
 * @param {ReturnType<typeof createLogger>} logger
 * @returns {string[]}
 */
function compareDupBaseline(measured, baseline, logger) {
  logger.log(
    `  baseline: clones=${baseline.clones} lines=${baseline.lines} percentage=${baseline.percentage}%`,
  )
  const over = []
  if (measured.clones > baseline.clones) {
    over.push(`clones ${measured.clones} > ${baseline.clones}`)
  }
  if (measured.lines > baseline.lines) {
    over.push(`lines ${measured.lines} > ${baseline.lines}`)
  }
  if (measured.percentage > baseline.percentage) {
    logger.log(
      `  note: percentage ${measured.percentage}% is above the recorded ${baseline.percentage}% (advisory only)`,
    )
  }
  return over
}

/**
 * Run the duplication quality gate against a JSON baseline.
 *
 * @param {{
 *   root?: string,
 *   baselineFile?: string,
 *   scanRoots?: string[],
 *   minTokens?: number | string,
 *   ignore?: string | string[],
 *   runPreflight?: boolean,
 *   silent?: boolean,
 * }} [options]
 * @returns {{
 *   ok: boolean,
 *   parsed: boolean,
 *   measured: { clones: number, lines: number, percentage: number } | null,
 *   baseline: { clones: number, lines: number, percentage: number } | null,
 *   over: string[],
 *   hasBaseline: boolean,
 * }}
 */
export function runDupGate(options = {}) {
  const cfg = { root: process.cwd(), ...DEFAULT_DUP_OPTIONS, ...options }
  const logger = createLogger(cfg.silent)
  const resolvedBaseline = resolveFrom(cfg.root, cfg.baselineFile, ['gate', 'dup_baseline.json'])
  const baseline = readBaseline(resolvedBaseline)
  const { parsed, measured, rawOutput } = measureDup(cfg)

  if (!parsed || measured === null) {
    logger.error('dup gate: could not parse jscpd output')
    logger.error(rawOutput.trim().split('\n').slice(-5).join('\n'))
    return {
      ok: false,
      parsed: false,
      measured: null,
      baseline: baseline ?? null,
      over: ['could not parse jscpd output'],
      hasBaseline: baseline !== undefined,
    }
  }

  logger.heading('duplication')
  logger.log(
    `  clones=${measured.clones} lines=${measured.lines} percentage=${measured.percentage}%`,
  )

  if (baseline === undefined) {
    logger.log('\nno baseline yet — run ratchet tighten to create it')
    return { ok: true, parsed: true, measured, baseline: null, over: [], hasBaseline: false }
  }

  const over = compareDupBaseline(measured, baseline, logger)
  if (over.length > 0) {
    logger.error(`\ndup gate failed: ${over.join(', ')}`)
    return { ok: false, parsed: true, measured, baseline, over, hasBaseline: true }
  }
  logger.log('  ok')
  return { ok: true, parsed: true, measured, baseline, over, hasBaseline: true }
}
