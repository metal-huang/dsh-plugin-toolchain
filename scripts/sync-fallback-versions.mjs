#!/usr/bin/env node
// 同步 packages/*/package.json 版本号到 packages/dsh-plugin-toolchain/src/bootstrap.mjs 的 FALLBACK_PACKAGE_VERSIONS。
// 保留外部依赖项（如 playwright-core），保证 `changeset version` 后版本一致性门禁与格式门禁自动全绿。
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_ROOT = join(import.meta.dirname, '..')
const FALLBACK_BLOCK_RE =
  /(export const FALLBACK_PACKAGE_VERSIONS = Object\.freeze\(\{\r?\n)([\s\S]*?)(\r?\n\}\))/

function readWorkspaceVersions(rootDir) {
  const pkgsDir = join(rootDir, 'packages')
  const versions = new Map()
  for (const ent of readdirSync(pkgsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const pjPath = join(pkgsDir, ent.name, 'package.json')
    if (!existsSync(pjPath)) continue
    const pkg = JSON.parse(readFileSync(pjPath, 'utf8'))
    if (typeof pkg.name === 'string' && typeof pkg.version === 'string') {
      versions.set(pkg.name, pkg.version)
    }
  }
  return versions
}

function parseExistingExternalEntries(blockBody, workspaceNames) {
  const extras = new Map()
  for (const line of blockBody.split(/\r?\n/)) {
    const m = /^\s*'([^']+)':\s*'([^']+)',?\s*$/.exec(line)
    if (!m) continue
    if (!workspaceNames.has(m[1])) extras.set(m[1], m[2])
  }
  return extras
}

export function syncFallbackVersions({ rootDir = DEFAULT_ROOT, write = true } = {}) {
  const bootstrapPath = join(rootDir, 'packages', 'dsh-plugin-toolchain', 'src', 'bootstrap.mjs')
  const original = readFileSync(bootstrapPath, 'utf8')
  const match = FALLBACK_BLOCK_RE.exec(original)
  if (!match) {
    throw new Error(`Could not locate FALLBACK_PACKAGE_VERSIONS block in ${bootstrapPath}`)
  }
  const workspaceVersions = readWorkspaceVersions(rootDir)
  const extras = parseExistingExternalEntries(match[2], new Set(workspaceVersions.keys()))
  const merged = new Map([...workspaceVersions.entries(), ...extras.entries()])
  const sortedNames = [...merged.keys()].sort((a, b) => a.localeCompare(b))
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const nextBody = sortedNames.map((name) => `  '${name}': '${merged.get(name)}',`).join(eol)
  const updated = original.replace(FALLBACK_BLOCK_RE, `$1${nextBody}$3`)
  const changed = updated !== original
  if (write && changed) writeFileSync(bootstrapPath, updated, 'utf8')
  return { bootstrapPath, changed, count: sortedNames.length }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = syncFallbackVersions()
  console.log(
    `[sync-fallback-versions] ${res.changed ? 'updated' : 'already in sync'} (${res.count} entries)`,
  )
}
