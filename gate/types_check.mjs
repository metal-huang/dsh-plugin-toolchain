// 类型契约门禁：
// 1) 运行 `tsc -p tsconfig.check.json --noEmit` 校验所有包 `.d.ts` 及开启 `// @ts-check` 的核心 `.mjs`；
// 2) 比对每个带 `.d.ts` 入口的运行时值导出与 `.d.ts` 值声明，防止手写类型声明与实现静默漂移。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { heading, ROOT } from './lib.mjs'

const PKG_ROOT = join(ROOT, 'packages')
const TSCONFIG = join(ROOT, 'tsconfig.check.json')
const TSC_BIN = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')

function runTsc() {
  const r = spawnSync(process.execPath, [TSC_BIN, '-p', TSCONFIG, '--noEmit'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  if (r.status !== 0) {
    process.stderr.write(r.stdout || '')
    process.stderr.write(r.stderr || '')
    return false
  }
  return true
}

function collectTypedEntries(pkgDir, pkg) {
  const entries = []
  const ex = pkg.exports
  if (ex && typeof ex === 'object') {
    for (const [subpath, cond] of Object.entries(ex)) {
      if (!cond || typeof cond !== 'object' || typeof cond.types !== 'string') continue
      const runtimeRel = cond.import || cond.default
      if (typeof runtimeRel !== 'string') continue
      entries.push({
        label: `${pkg.name}${subpath === '.' ? '' : subpath.slice(1)}`,
        typesPath: resolve(pkgDir, cond.types),
        runtimePath: resolve(pkgDir, runtimeRel),
      })
    }
  } else if (typeof pkg.types === 'string' && typeof pkg.main === 'string') {
    entries.push({
      label: pkg.name,
      typesPath: resolve(pkgDir, pkg.types),
      runtimePath: resolve(pkgDir, pkg.main),
    })
  }
  return entries
}

function resolveDtsImport(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [
    base,
    base.replace(/\.mjs$/, '.d.mts'),
    base.replace(/\.js$/, '.d.ts'),
    `${base}.d.ts`,
    join(base, 'index.d.ts'),
  ]
  return candidates.find((c) => existsSync(c)) || null
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function parseNamedExportList(block, names) {
  for (const part of block.split(',')) {
    const item = part.trim()
    if (!item || item.startsWith('type ')) continue
    const asMatch = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(item)
    const id = asMatch ? asMatch[1] : /^([A-Za-z_$][\w$]*)$/.exec(item)?.[1]
    if (id) names.add(id)
  }
}

function collectValueExportsFromDts(dtsPath, seen = new Set()) {
  const abs = resolve(dtsPath)
  if (seen.has(abs)) return new Set()
  seen.add(abs)
  const cleaned = stripComments(readFileSync(abs, 'utf8'))
  const names = new Set()

  const valueDeclRe =
    /^\s*export\s+(?:declare\s+)?(?:const|let|var|function|class|abstract\s+class|enum)\s+([A-Za-z_$][\w$]*)/gm
  for (const m of cleaned.matchAll(valueDeclRe)) names.add(m[1])

  const namedRe = /^\s*export\s+(?!type\b)\{([^}]+)\}/gm
  for (const m of cleaned.matchAll(namedRe)) parseNamedExportList(m[1], names)

  const starRe = /^\s*export\s+\*\s+from\s+['"]([^'"]+)['"]/gm
  for (const m of cleaned.matchAll(starRe)) {
    const target = resolveDtsImport(abs, m[1])
    if (target) {
      for (const n of collectValueExportsFromDts(target, seen)) names.add(n)
    }
  }
  return names
}

async function checkExportAlignment() {
  const failures = []
  let checked = 0
  const dirs = readdirSync(PKG_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(PKG_ROOT, d.name, 'package.json')))
    .map((d) => d.name)

  for (const dirName of dirs) {
    const pkgDir = join(PKG_ROOT, dirName)
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    for (const entry of collectTypedEntries(pkgDir, pkg)) {
      checked += 1
      const mod = await import(pathToFileURL(entry.runtimePath).href)
      const runtimeExports = new Set(Object.keys(mod).filter((k) => k !== 'default'))
      const dtsExports = collectValueExportsFromDts(entry.typesPath)

      const missingInDts = [...runtimeExports].filter((k) => !dtsExports.has(k)).sort()
      const missingInRuntime = [...dtsExports].filter((k) => !runtimeExports.has(k)).sort()

      if (missingInDts.length) {
        failures.push(`${entry.label}: 运行时已导出但 .d.ts 缺失 -> ${missingInDts.join(', ')}`)
      }
      if (missingInRuntime.length) {
        failures.push(`${entry.label}: .d.ts 已声明但运行时缺失 -> ${missingInRuntime.join(', ')}`)
      }
    }
  }
  return { checked, failures }
}

heading('types')
const tscOk = runTsc()
const { checked, failures } = await checkExportAlignment()
console.log(`  tsc --noEmit: ${tscOk ? 'ok' : 'FAILED'}`)
console.log(`  .d.ts export alignment checked: ${checked} entrypoint(s)`)
for (const msg of failures) console.error(`  ✗ ${msg}`)

if (!tscOk || failures.length > 0) {
  process.exit(1)
}
console.log('  ok')
