// @ts-check
/**
 * Prettier format gate runner ("constrain new code only" frozen-file posture).
 * Dynamically imports `prettier` from the target repo's `node_modules`.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createLogger,
  importRepoPackage,
  normalizeExtensions,
  readBaseline,
  resolveFrom,
  walkFiles,
} from './shared.mjs'

/**
 * Collect deduplicated repo-relative candidate file paths across scanRoots and scanFiles.
 * @param {string} root
 * @param {string[]} scanRoots
 * @param {string[]} scanFiles
 * @param {string[]} extensions
 * @returns {string[]}
 */
function collectCandidates(root, scanRoots, scanFiles, extensions) {
  const normalizedExts = normalizeExtensions(extensions)
  const seen = new Set()
  /** @type {string[]} */
  const out = []
  /** @param {string} file */
  const add = (file) => {
    const clean = file.split('\\').join('/')
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  for (const dir of scanRoots) {
    for (const file of walkFiles(root, dir, normalizedExts)) add(file)
  }
  for (const file of scanFiles) add(file)
  return out
}

/**
 * Check candidate files using the target repo's Prettier installation.
 *
 * @param {{
 *   root?: string,
 *   scanRoots?: string[],
 *   scanFiles?: string[],
 *   extensions?: string[],
 *   frozen?: Set<string>,
 * }} [options]
 */
export async function measureFormat({
  root = process.cwd(),
  scanRoots = ['packages', 'gate', 'scripts'],
  scanFiles = [],
  extensions = ['.js', '.mjs'],
  frozen = new Set(),
} = {}) {
  const mod = await importRepoPackage(root, 'prettier')
  const prettier = mod.default ?? mod
  if (typeof prettier?.check !== 'function') {
    throw new Error(`Resolved prettier from "${root}" does not export check()`)
  }

  const candidates = collectCandidates(root, scanRoots, scanFiles, extensions)
  const dirty = []
  let checked = 0

  for (const file of candidates) {
    if (frozen.has(file)) continue
    const absolute = join(root, file)
    let source
    try {
      source = readFileSync(absolute, 'utf8')
    } catch {
      continue
    }
    const info = await prettier.getFileInfo(absolute)
    if (info.ignored) continue
    checked += 1
    const options = await prettier.resolveConfig(absolute)
    const isFormatted = await prettier.check(source, { ...options, filepath: absolute })
    if (!isFormatted) dirty.push(file)
  }

  return { checked, dirty, candidates }
}

/**
 * Run the Prettier format gate against a frozen-file baseline.
 *
 * @param {{
 *   root?: string,
 *   baselineFile?: string,
 *   scanRoots?: string[],
 *   scanFiles?: string[],
 *   extensions?: string[],
 *   silent?: boolean,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   checked: number,
 *   frozenCount: number,
 *   dirty: string[],
 *   hasBaseline: boolean,
 * }>}
 */
export async function runFormatGate({
  root = process.cwd(),
  baselineFile,
  scanRoots = ['packages', 'gate', 'scripts'],
  scanFiles = [],
  extensions = ['.js', '.mjs'],
  silent = false,
} = {}) {
  const logger = createLogger(silent)
  const resolvedBaseline = resolveFrom(root, baselineFile, ['gate', 'format_baseline.json'])
  const baseline = readBaseline(resolvedBaseline)
  const frozen = new Set(baseline?.files ?? [])

  const { checked, dirty } = await measureFormat({
    root,
    scanRoots,
    scanFiles,
    extensions,
    frozen,
  })

  logger.heading('format')
  logger.log(`  checked: ${checked}`)
  logger.log(`  frozen (pre-existing): ${frozen.size}`)
  logger.log(`  new dirty files: ${dirty.length}`)
  for (const file of dirty) logger.log(`    ${file}`)

  if (dirty.length > 0) {
    logger.error('\nformat gate failed: files outside the baseline must be Prettier-clean')
    logger.error('run prettier --write on the files above')
    return {
      ok: false,
      checked,
      frozenCount: frozen.size,
      dirty,
      hasBaseline: baseline !== undefined,
    }
  }
  logger.log('  ok')
  return {
    ok: true,
    checked,
    frozenCount: frozen.size,
    dirty,
    hasBaseline: baseline !== undefined,
  }
}
