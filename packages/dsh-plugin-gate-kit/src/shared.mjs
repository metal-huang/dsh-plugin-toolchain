// @ts-check
/**
 * Internal shared helpers for gate-kit runners (zero runtime dependencies).
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SKIP_DIRS = new Set(['node_modules', '.git'])
const DEFAULT_EXTENSIONS = ['.js', '.mjs']

/**
 * Compute a repo-relative path with forward slashes for stable baselines.
 * @param {string} root
 * @param {string} absolute
 * @returns {string}
 */
export function relPath(root, absolute) {
  return relative(root, absolute).split('\\').join('/')
}

/**
 * Resolve an explicit path (absolute or relative to root) or fall back to a default under root.
 * @param {string} root
 * @param {string | undefined} target
 * @param {string[]} fallbackSegments
 * @returns {string}
 */
export function resolveFrom(root, target, fallbackSegments) {
  if (target === undefined) return join(root, ...fallbackSegments)
  return isAbsolute(target) ? target : resolve(root, target)
}

/**
 * Read and parse a JSON baseline file, returning undefined if absent or invalid.
 * @param {string} file
 * @returns {any}
 */
export function readBaseline(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Write a pretty-printed JSON file with a trailing newline, ensuring parent dirs exist.
 * @param {string} file
 * @param {unknown} value
 */
export function writeJsonFile(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Create a stdout/stderr logger that can be silenced for programmatic callers.
 * @param {boolean} [silent]
 */
export function createLogger(silent = false) {
  return {
    /** @param {...unknown} args */
    log: (...args) => {
      if (!silent) console.log(...args)
    },
    /** @param {...unknown} args */
    error: (...args) => {
      if (!silent) console.error(...args)
    },
    /** @param {string} title */
    heading: (title) => {
      if (!silent) console.log(`\n=== ${title} ===`)
    },
  }
}

/**
 * Create a Node `require` anchored at `<root>/package.json`.
 * @param {string} root
 */
export function createRepoRequire(root) {
  return createRequire(join(root, 'package.json'))
}

/**
 * Fallback entry lookup for pure-ESM packages when CJS `require.resolve` rejects them.
 * @param {NodeRequire} req
 * @param {string} pkgName
 * @param {unknown} originalError
 * @returns {string}
 */
function resolveEsmEntry(req, pkgName, originalError) {
  let pkgJsonPath
  try {
    pkgJsonPath = req.resolve(`${pkgName}/package.json`)
  } catch {
    throw originalError
  }
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  const rootExport = typeof pkg.exports === 'string' ? pkg.exports : pkg.exports?.['.']
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : (rootExport?.import ?? rootExport?.default ?? pkg.main)
  if (typeof entry !== 'string') throw originalError
  return resolve(dirname(pkgJsonPath), entry)
}

/**
 * Dynamically import a package installed in the target repo's `node_modules`.
 * @param {string} root
 * @param {string} pkgName
 * @returns {Promise<any>}
 */
export async function importRepoPackage(root, pkgName) {
  const req = createRepoRequire(root)
  let resolved
  try {
    resolved = req.resolve(pkgName)
  } catch (err) {
    resolved = resolveEsmEntry(req, pkgName, err)
  }
  return import(pathToFileURL(resolved).href)
}

/**
 * Read a package's version from the target repo's `node_modules`, or undefined if unavailable.
 * @param {string} root
 * @param {string} pkgName
 * @returns {string | undefined}
 */
export function readRepoPackageVersion(root, pkgName) {
  try {
    const req = createRepoRequire(root)
    return req(`${pkgName}/package.json`)?.version
  } catch {
    return undefined
  }
}

/**
 * Normalize extension filters to lowercase dot-prefixed strings.
 * @param {string[]} [extensions]
 * @returns {string[]}
 */
export function normalizeExtensions(extensions = DEFAULT_EXTENSIONS) {
  return extensions.map((ext) => {
    const lower = String(ext).toLowerCase()
    return lower.startsWith('.') ? lower : `.${lower}`
  })
}

/**
 * Check whether a filename matches any normalized extension.
 * @param {string} filename
 * @param {string[]} normalizedExts
 * @returns {boolean}
 */
function matchesExtension(filename, normalizedExts) {
  const lower = filename.toLowerCase()
  return normalizedExts.some((ext) => lower.endsWith(ext))
}

/**
 * Recursively collect files with matching extensions under a directory relative to root.
 * Skips `node_modules` and `.git`.
 * @param {string} root
 * @param {string} relativeDir
 * @param {string[]} normalizedExts
 * @returns {string[]}
 */
export function walkFiles(root, relativeDir, normalizedExts) {
  /** @type {string[]} */
  const out = []
  let entries
  try {
    entries = readdirSync(join(root, relativeDir), { withFileTypes: true })
  } catch {
    return out
  }
  const cleanDir = relativeDir.split('\\').join('/').replace(/\/+$/, '')
  for (const entry of entries) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
    const child = cleanDir === '' || cleanDir === '.' ? entry.name : `${cleanDir}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...walkFiles(root, child, normalizedExts))
    } else if (matchesExtension(entry.name, normalizedExts)) {
      out.push(child)
    }
  }
  return out
}
