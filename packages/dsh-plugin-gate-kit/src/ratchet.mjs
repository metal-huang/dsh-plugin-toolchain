// @ts-check
/**
 * Ratchet tightening: recomputes lint, duplication, and format baselines downward-only
 * (unless `seed: true` is passed to explicitly accept an increase or initial seed).
 */

import { measureDup } from './dup.mjs'
import { measureFormat } from './format.mjs'
import { measureLint } from './lint.mjs'
import { createLogger, readBaseline, resolveFrom, writeJsonFile } from './shared.mjs'

const DEFAULT_RATCHET_OPTIONS = {
  lintTargets: ['.'],
  dupScanRoots: ['packages', 'gate'],
  dupMinTokens: 50,
  dupIgnore: ['**/*.md'],
  dupRunPreflight: false,
  formatScanRoots: ['packages', 'gate', 'scripts'],
  formatScanFiles: [],
  formatExtensions: ['.js', '.mjs'],
  seed: false,
  silent: false,
}

/**
 * Persist a numeric baseline when it moves down, is newly created, or is seeded.
 * @param {{
 *   file: string,
 *   value: unknown,
 *   before: number | undefined,
 *   after: number,
 *   key: string,
 *   seed: boolean,
 *   logger: ReturnType<typeof createLogger>,
 * }} input
 */
function saveNumericBaseline({ file, value, before, after, key, seed, logger }) {
  if (before !== undefined && after > before && !seed) {
    logger.log(`  ${key}: ${after} > ${before} — baseline NOT raised (pass --seed to accept)`)
    return { updated: false, raised: true, seeded: false }
  }
  writeJsonFile(file, value)
  const seeded = before !== undefined && after > before
  logger.log(`  ${key}: ${before ?? '(new)'} -> ${after}${seeded ? ' (seeded)' : ''}`)
  return { updated: true, raised: false, seeded }
}

/**
 * Recompute and ratchet the ESLint warning baseline.
 * @param {{
 *   root: string,
 *   file: string,
 *   targets: string[],
 *   seed: boolean,
 *   logger: ReturnType<typeof createLogger>,
 * }} opts
 */
async function tightenLint({ root, file, targets, seed, logger }) {
  const { errors, warnings, toolVersion } = await measureLint({ root, targets })
  logger.log('\nlint')
  if (errors > 0) logger.log(`  ${errors} error(s) present — fix them before tightening`)

  const stored = readBaseline(file)
  const before = stored?.max_warnings
  const nextMax = seed ? warnings : Math.min(warnings, before ?? warnings)
  const value = {
    max_warnings: nextMax,
    ...(toolVersion !== undefined ? { tool_version: toolVersion } : {}),
    scan_args: ['eslint', ...targets],
  }
  const status = saveNumericBaseline({
    file,
    value,
    before,
    after: warnings,
    key: 'max_warnings',
    seed,
    logger,
  })
  return { ...status, before: before ?? null, after: warnings, errors, warnings }
}

/**
 * Recompute and ratchet the jscpd duplication baseline.
 * @param {{
 *   root: string,
 *   file: string,
 *   scanRoots: string[],
 *   minTokens: number | string,
 *   ignore: string | string[],
 *   runPreflight: boolean,
 *   seed: boolean,
 *   logger: ReturnType<typeof createLogger>,
 * }} opts
 */
function tightenDup({ root, file, scanRoots, minTokens, ignore, runPreflight, seed, logger }) {
  const { parsed, measured, scanArgs } = measureDup({
    root,
    scanRoots,
    minTokens,
    ignore,
    runPreflight,
  })
  logger.log('\nduplication')
  if (!parsed || measured === null) {
    logger.log('  could not parse jscpd output — baseline left unchanged')
    return { updated: false, parsed: false, raised: false, before: null, after: null }
  }

  const stored = readBaseline(file)
  const before = stored?.clones
  const tighter = seed || stored === undefined || measured.clones < stored.clones
  const next = tighter
    ? { ...measured, tool_version: '5', scan_args: scanArgs }
    : {
        clones: stored.clones,
        lines: stored.lines,
        percentage: stored.percentage,
        tool_version: '5',
        scan_args: scanArgs,
      }
  const status = saveNumericBaseline({
    file,
    value: next,
    before,
    after: measured.clones,
    key: 'clones',
    seed,
    logger,
  })
  return { ...status, parsed: true, before: before ?? null, after: measured.clones, measured }
}

/**
 * Recompute and ratchet the Prettier frozen-file baseline.
 * @param {{
 *   root: string,
 *   file: string,
 *   scanRoots: string[],
 *   scanFiles: string[],
 *   extensions: string[],
 *   seed: boolean,
 *   logger: ReturnType<typeof createLogger>,
 * }} opts
 */
async function tightenFormat({ root, file, scanRoots, scanFiles, extensions, seed, logger }) {
  const { dirty } = await measureFormat({
    root,
    scanRoots,
    scanFiles,
    extensions,
    frozen: new Set(),
  })
  logger.log('\nformat')
  const stored = readBaseline(file)
  const hasStored = stored !== undefined && Array.isArray(stored.files)
  const previousFiles = hasStored ? stored.files : []
  const prevSet = new Set(previousFiles)

  const regressed = hasStored && !seed ? dirty.filter((f) => !prevSet.has(f)).sort() : []
  const kept = (hasStored && !seed ? dirty.filter((f) => prevSet.has(f)) : [...dirty]).sort()

  if (regressed.length > 0) {
    logger.log(`  ${regressed.length} file(s) newly unformatted — NOT frozen, format them:`)
    for (const f of regressed) logger.log(`    ${f}`)
  }
  writeJsonFile(file, { files: kept })
  logger.log(`  frozen files: ${previousFiles.length} -> ${kept.length}`)
  return { updated: true, before: previousFiles.length, after: kept.length, kept, regressed }
}

/**
 * Return false when a baseline file option explicitly disables that ratchet section.
 * @param {string | null | false | undefined} value
 * @returns {boolean}
 */
function isEnabled(value) {
  return value !== null && value !== false
}

/**
 * Recompute lint, duplication, and format baselines downward-only (unless `seed: true`).
 * Pass `null` or `false` for any `*BaselineFile` to skip that gate.
 *
 * @param {{
 *   root?: string,
 *   lintBaselineFile?: string | null | false,
 *   dupBaselineFile?: string | null | false,
 *   formatBaselineFile?: string | null | false,
 *   lintTargets?: string[],
 *   dupScanRoots?: string[],
 *   dupMinTokens?: number | string,
 *   dupIgnore?: string | string[],
 *   dupRunPreflight?: boolean,
 *   formatScanRoots?: string[],
 *   formatScanFiles?: string[],
 *   formatExtensions?: string[],
 *   seed?: boolean,
 *   silent?: boolean,
 * }} [options]
 */
export async function runRatchetTighten(options = {}) {
  const cfg = { root: process.cwd(), ...DEFAULT_RATCHET_OPTIONS, ...options }
  const logger = createLogger(cfg.silent)

  const lint = isEnabled(cfg.lintBaselineFile)
    ? await tightenLint({
        root: cfg.root,
        file: resolveFrom(cfg.root, /** @type {string | undefined} */ (cfg.lintBaselineFile), [
          'gate',
          'lint_baseline.json',
        ]),
        targets: cfg.lintTargets,
        seed: cfg.seed,
        logger,
      })
    : null

  const dup = isEnabled(cfg.dupBaselineFile)
    ? tightenDup({
        root: cfg.root,
        file: resolveFrom(cfg.root, /** @type {string | undefined} */ (cfg.dupBaselineFile), [
          'gate',
          'dup_baseline.json',
        ]),
        scanRoots: cfg.dupScanRoots,
        minTokens: cfg.dupMinTokens,
        ignore: cfg.dupIgnore,
        runPreflight: cfg.dupRunPreflight,
        seed: cfg.seed,
        logger,
      })
    : null

  const format = isEnabled(cfg.formatBaselineFile)
    ? await tightenFormat({
        root: cfg.root,
        file: resolveFrom(cfg.root, /** @type {string | undefined} */ (cfg.formatBaselineFile), [
          'gate',
          'format_baseline.json',
        ]),
        scanRoots: cfg.formatScanRoots,
        scanFiles: cfg.formatScanFiles,
        extensions: cfg.formatExtensions,
        seed: cfg.seed,
        logger,
      })
    : null

  logger.log('\nbaselines updated — commit them with the change they measure')

  const ok = (lint?.errors ?? 0) === 0 && (dup?.parsed ?? true)
  return { ok, lint, dup, format }
}
