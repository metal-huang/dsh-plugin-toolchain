// `graduate` 创造模式原型毕业器：将工作区 `.dsh-created-plugins/<id>` 中的官方原型无损导出为独立工程。
// 严格原则：
// 1. 只读取授权工作区的 `.dsh-created-plugins/`（逐级 containment 校验），绝不反向读写真实 profile 目录；
// 2. 绝不原地修改原原型，目标目录与源目录/子目录重叠或穿越符号链接时（含 --force）一律硬阻断；
// 3. 损坏的 0.4.0 `bundle/` 目录绝不静默退回外层草稿根；
// 4. 结构化迁移 JSON/流式/块状 `cordis.patch.yml` 及动态解析的 client 入口，未迁移成功则阻断；
// 5. 默认保持 private: true，绝不未经确认替作者选择 MIT 许可证。

import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { normalizeBundleId } from 'dsh-plugin-scaffold-kit'
import {
  BOOTSTRAP_PROFILES,
  getTierPackageSpec,
  mergeKeyMap,
  renderMinimalE2eConfig,
  renderMinimalE2eSpec,
} from '../bootstrap.mjs'
import { resolveTargetDir } from '../tools.mjs'
import {
  migrateCordisPatch,
  migrateModuleLoaderId,
  resolveClientEntryRelPaths,
} from './patch-migrate.mjs'
import {
  applyProjectPlan,
  assertDestinationRootSafe,
  assertValidProfile,
  buildFileChange,
  canonicalizeWithMissingTail,
  checkHardlinkConflict,
  checkTargetTypeConflict,
  findSymlinkInTargetTree,
  formatShellCommand,
  isSameOrSubpath,
  isSymlinkOrReparse,
  lstatOrNull,
  readFileTextSafe,
  toPublicProjectPlan,
  validatePackageName,
} from './plan.mjs'

export const CREATED_PLUGINS_DIR = '.dsh-created-plugins'

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  '.tmp',
  '.cache',
  '.DS_Store',
  'dist-cache',
  '__pycache__',
])

const EXCLUDED_FILE_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|npm-debug\.log.*)$/i
const TEXT_EXTS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.json',
  '.yml',
  '.yaml',
  '.md',
  '.css',
  '.html',
  '.svg',
  '.txt',
])

const CLIENT_SRC_REL_PATHS = [
  ['src', 'client.js'],
  ['src', 'client.jsx'],
  ['src', 'client.tsx'],
]
const SOURCE_FILE_RE = /\.(?:[cm]?js|[jt]sx?|mjs)$/i

function isExcludedRelPath(relPath) {
  const norm = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
  const parts = norm.split('/').filter(Boolean)
  if (parts.some((seg) => EXCLUDED_DIRS.has(seg))) return true
  const base = parts.at(-1) || ''
  return EXCLUDED_FILE_RE.test(base)
}

function readJsonOrNull(filePath) {
  const st = lstatOrNull(filePath)
  if (!st || st.isSymbolicLink() || !st.isFile()) return null
  const raw = readFileTextSafe(filePath)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function evaluatePrototypeCompleteness({
  hasClientDeclared,
  hasIndex,
  hasClientBuilt,
  hasClientSrc,
  hasBuildScript,
}) {
  if (!hasClientDeclared && !hasClientBuilt) {
    return { sourceComplete: Boolean(hasIndex), buildReproducible: true }
  }
  if (hasClientSrc) {
    return { sourceComplete: true, buildReproducible: Boolean(hasBuildScript) }
  }
  if (hasClientBuilt) {
    return { sourceComplete: false, buildReproducible: false }
  }
  return { sourceComplete: 'unknown', buildReproducible: 'unknown' }
}

function hasAnyExisting(dir, relPaths) {
  return relPaths.some((parts) => {
    const st = lstatOrNull(join(dir, ...parts))
    return Boolean(st && !st.isSymbolicLink())
  })
}

function hasOuterWorkspaceSource(protoDir) {
  if (hasAnyExisting(protoDir, CLIENT_SRC_REL_PATHS)) return true
  const srcDir = join(protoDir, 'src')
  const st = lstatOrNull(srcDir)
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false
  try {
    return readdirSync(srcDir, { withFileTypes: true }).some(
      (ent) => ent.isFile() && SOURCE_FILE_RE.test(ent.name),
    )
  } catch {
    return false
  }
}

function checkManifestFile(filePath, label) {
  const st = lstatOrNull(filePath)
  if (st === null) return `${label} is missing`
  if (st.isSymbolicLink()) return `${label} must be a regular file, not a symbolic link`
  if (!st.isFile()) return `${label} is not a regular file`
  return null
}

/**
 * 解析创造模式原型的真实包根目录：
 * - DSH 0.4.0+（PR #10659）将交付包放在 `<protoDir>/bundle/`，外层 `<protoDir>/` 为草稿区；
 * - 只要 `bundle` 条目存在即按 0.4.0 布局处理，损坏时返回 `deliveryLayout: 'broken-bundle'` 绝不静默退回 `root`；
 * - 仅当 `bundle` 条目不存在时才按 DSH 0.3.x `root` 布局解析。
 */
export function resolvePrototypePackageDir(protoDir) {
  const bundleDir = join(protoDir, 'bundle')
  const bundleSt = lstatOrNull(bundleDir)
  if (bundleSt !== null) {
    if (bundleSt.isSymbolicLink()) {
      return {
        packageDir: bundleDir,
        deliveryLayout: 'broken-bundle',
        invalidReason: 'bundle/ must be a real directory, not a symbolic link',
      }
    }
    if (!bundleSt.isDirectory()) {
      return {
        packageDir: bundleDir,
        deliveryLayout: 'broken-bundle',
        invalidReason: 'bundle exists but is not a directory',
      }
    }
    const pkgErr = checkManifestFile(join(bundleDir, 'package.json'), 'bundle/package.json')
    if (pkgErr) {
      return { packageDir: bundleDir, deliveryLayout: 'broken-bundle', invalidReason: pkgErr }
    }
    return { packageDir: bundleDir, deliveryLayout: 'bundle', invalidReason: null }
  }
  const rootPkgSt = lstatOrNull(join(protoDir, 'package.json'))
  if (rootPkgSt?.isSymbolicLink()) {
    return {
      packageDir: protoDir,
      deliveryLayout: 'root',
      invalidReason: 'package.json must be a regular file, not a symbolic link',
    }
  }
  return { packageDir: protoDir, deliveryLayout: 'root', invalidReason: null }
}

function stringOrNull(value) {
  return typeof value === 'string' ? value : null
}

function readPrototypePatchState(packageDir) {
  const patchSt = lstatOrNull(join(packageDir, 'cordis.patch.yml'))
  if (patchSt?.isSymbolicLink()) {
    return {
      hasPatch: false,
      patchErr: 'cordis.patch.yml must be a regular file, not a symbolic link',
    }
  }
  return { hasPatch: Boolean(patchSt?.isFile()), patchErr: null }
}

function inspectPrototypeEntries(packageDir, pkg) {
  const hasIndex = hasAnyExisting(packageDir, [['index.js'], ['index.mjs']])
  const hasClientBuilt = Boolean(lstatOrNull(join(packageDir, 'client.js'))?.isFile())
  const hasClientSrc = hasAnyExisting(packageDir, CLIENT_SRC_REL_PATHS)
  const hasBuildScript = Boolean(pkg?.scripts?.build || existsSync(join(packageDir, 'build.mjs')))
  const hasClientDeclared = Boolean(pkg?.dsh?.client)
  const completeness = evaluatePrototypeCompleteness({
    hasClientDeclared,
    hasIndex,
    hasClientBuilt,
    hasClientSrc,
    hasBuildScript,
  })
  return { hasIndex, hasClientBuilt, hasClientSrc, hasClientDeclared, completeness }
}

function buildInvalidPrototypeInfo(protoDir, id, layout) {
  return {
    id,
    dir: protoDir,
    packageDir: layout.packageDir,
    deliveryLayout: layout.deliveryLayout,
    valid: false,
    invalidReason: layout.invalidReason || 'broken bundle layout',
    packageName: null,
    version: null,
    description: null,
    isReservedLocalName: false,
    hasPatch: false,
    hasHostEntry: false,
    hasClientEntry: false,
    sourceComplete: 'unknown',
    buildReproducible: 'unknown',
    hasOuterSource: false,
  }
}

function inspectPrototypeDir(protoDir, id) {
  const layout = resolvePrototypePackageDir(protoDir)
  if (layout.deliveryLayout === 'broken-bundle' || layout.invalidReason) {
    return buildInvalidPrototypeInfo(protoDir, id, layout)
  }
  const { packageDir, deliveryLayout } = layout
  const { hasPatch, patchErr } = readPrototypePatchState(packageDir)
  const invalidReason = patchErr || null
  const pkg = invalidReason ? null : readJsonOrNull(join(packageDir, 'package.json'))
  const entries = inspectPrototypeEntries(packageDir, pkg)
  const packageName = stringOrNull(pkg?.name)
  const hasOuterSource =
    deliveryLayout === 'bundle' && !entries.hasClientSrc && hasOuterWorkspaceSource(protoDir)

  return {
    id,
    dir: protoDir,
    packageDir,
    deliveryLayout,
    valid: Boolean(!invalidReason && pkg && hasPatch),
    ...(invalidReason ? { invalidReason } : {}),
    packageName,
    version: stringOrNull(pkg?.version),
    description: stringOrNull(pkg?.description),
    isReservedLocalName: Boolean(packageName?.startsWith('@dsh-local/')),
    hasPatch,
    hasHostEntry: entries.hasIndex,
    hasClientEntry: entries.hasClientDeclared || entries.hasClientBuilt,
    ...entries.completeness,
    hasOuterSource,
  }
}

function assertContainedRealDir(parentDir, childDir, label) {
  const st = lstatOrNull(childDir)
  if (!st) return null
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${label} must be a real directory (symbolic links are not allowed)`)
  }
  const realParent = realpathSync(parentDir)
  const realChild = realpathSync(childDir)
  if (!isSameOrSubpath(realParent, realChild) || realParent === realChild) {
    throw new Error(`${label} escapes authorized workspace boundary`)
  }
  return realChild
}

/**
 * 列出授权工作区 `.dsh-created-plugins/` 下的直接子目录原型（纯只读 + 逐层 containment 校验）。
 */
export function listCreatedPrototypes({ workspaceDir, baseCwd = null } = {}) {
  const ws = resolveTargetDir(workspaceDir, { field: 'workspaceDir', baseCwd, allowDefault: true })
  const root = join(ws, CREATED_PLUGINS_DIR)
  const rootSt = lstatOrNull(root)
  if (rootSt === null) {
    return { workspaceDir: ws, prototypesRoot: root, exists: false, prototypes: [] }
  }
  assertContainedRealDir(ws, root, CREATED_PLUGINS_DIR)
  const realWs = realpathSync(ws)
  const prototypes = []
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.isSymbolicLink()) continue
    const full = join(root, ent.name)
    if (isSymlinkOrReparse(full)) continue
    if (!isSameOrSubpath(realWs, realpathSync(full))) continue
    prototypes.push(inspectPrototypeDir(full, ent.name))
  }
  prototypes.sort((a, b) => a.id.localeCompare(b.id))
  return { workspaceDir: ws, prototypesRoot: root, exists: true, prototypes }
}

function resolveInPackageSymlink(abs, rel, realRoot) {
  if (isExcludedRelPath(rel)) return null
  const rawLink = readlinkSync(abs)
  if (isAbsolute(rawLink)) {
    throw new Error(
      `Refusing to graduate absolute symbolic link "${rel}" (DSH bundles require relative in-package links)`,
    )
  }
  let realTarget
  try {
    realTarget = realpathSync(abs)
  } catch {
    throw new Error(`Refusing to graduate dangling or cyclic symbolic link "${rel}"`)
  }
  if (!isSameOrSubpath(realRoot, realTarget)) {
    throw new Error(`Refusing to graduate symbolic link escaping package root: "${rel}"`)
  }
  const targetRel = relative(realRoot, realTarget).replace(/\\/g, '/')
  if (isExcludedRelPath(targetRel)) return null
  const targetSt = statSync(realTarget)
  if (!targetSt.isFile()) {
    throw new Error(`Refusing to graduate directory symbolic link "${rel}"`)
  }
  return { rel, abs: realTarget, size: targetSt.size, materializedFromSymlink: rawLink }
}

function collectSourceFiles(rootDir, relPrefix = '', realRoot = realpathSync(rootDir)) {
  const collected = []
  for (const ent of readdirSync(join(rootDir, relPrefix), { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(ent.name)) continue
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
    const abs = join(rootDir, rel)
    const st = lstatOrNull(abs)
    if (!st) continue
    if (st.isSymbolicLink()) {
      // 对齐 DSH 0.4.0 generated-bundle.ts validateLinks：仅允许包内安全相对文件链接（且链接与目标均不命中排除规则）。
      const item = resolveInPackageSymlink(abs, rel, realRoot)
      if (item) collected.push(item)
    } else if (st.isDirectory()) {
      collected.push(...collectSourceFiles(rootDir, rel, realRoot))
    } else if (st.isFile() && !EXCLUDED_FILE_RE.test(ent.name)) {
      collected.push({ rel, abs, size: st.size })
    }
  }
  return collected
}

function scanUnresolvedReferences(relPath, text, needles) {
  const hits = []
  const lines = text.split(/\r?\n/)
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]
    for (const needle of needles) {
      if (needle && line.includes(needle)) {
        hits.push({
          file: relPath,
          line: idx + 1,
          token: needle,
          snippet: line.trim().slice(0, 140),
        })
        break
      }
    }
  }
  return hits
}

function buildGraduatedPackageJson(
  oldPkg,
  newName,
  profile,
  { e2eConfigName, force = false } = {},
) {
  const tierSpec = getTierPackageSpec(profile, { e2eConfigName })
  const scriptMerge = mergeKeyMap(oldPkg.scripts, null, tierSpec.scripts, { force })
  const devDepMerge = mergeKeyMap(
    oldPkg.devDependencies,
    oldPkg.dependencies,
    tierSpec.devDependencies,
    { force },
  )
  const next = {
    ...oldPkg,
    name: newName,
    private: true,
    scripts: scriptMerge.merged,
    devDependencies: devDepMerge.merged,
  }
  const dependencies = [
    ...Object.entries(devDepMerge.added).map(([name, version]) => ({
      name,
      version,
      section: 'devDependencies',
      operation: 'add',
    })),
    ...Object.entries(devDepMerge.skipped).map(([name, version]) => ({
      name,
      version,
      section: 'devDependencies',
      operation: 'preserve',
    })),
  ]
  return {
    content: JSON.stringify(next, null, 2) + '\n',
    dependencies,
    preservedScripts: scriptMerge.skipped,
    preservedDevDependencies: devDepMerge.skipped,
  }
}

function buildGraduateWarnings(
  oldPkg,
  protoInfo,
  unresolvedReferences,
  { materializedLinks = [], force = false } = {},
) {
  const warnings = []
  if (!oldPkg.license) {
    warnings.push({
      code: 'license-requires-confirmation',
      detail: 'No license declared in prototype; choose a license explicitly before publishing.',
    })
  }
  if (!oldPkg.repository) {
    warnings.push({
      code: 'repository-missing',
      detail: 'Repository metadata is missing; required for npm OIDC / awesome-dsh-plugin.',
    })
  }
  if (!oldPkg.author) {
    warnings.push({
      code: 'author-missing',
      detail: 'Author field is missing; add author metadata before public release.',
    })
  }
  if (protoInfo.sourceComplete === false) {
    warnings.push({
      code: 'compiled-client-only',
      detail:
        'Prototype contains compiled client.js without editable src/client.js; existing client.js is preserved untouched.',
    })
  }
  if (protoInfo.deliveryLayout === 'bundle' && protoInfo.hasOuterSource) {
    warnings.push({
      code: 'outer-workspace-source-not-copied',
      detail:
        'Prototype uses bundle/ delivery layout without bundle/src/client.* while outer prototype directory contains source files; only bundle/ was graduated to avoid copying draft artifacts. Copy editable source manually if needed.',
    })
  }
  if (materializedLinks.length > 0) {
    warnings.push({
      code: 'materialized-in-package-symlink',
      detail: `Materialized ${materializedLinks.length} relative in-package file symlink(s) as regular files for portability: ${materializedLinks.join(', ')}`,
    })
  }
  if (force) {
    warnings.push({
      code: 'force-overwrite-enabled',
      detail:
        '--force is enabled: existing regular files at destination may be overwritten; verify target directory before applying.',
    })
  }
  if (unresolvedReferences.length > 0) {
    warnings.push({
      code: 'unresolved-identity-references',
      detail: `${unresolvedReferences.length} residual reference(s) to the old package/row identity require manual review.`,
    })
  }
  return warnings
}

function assertSafePrototypeId(prototypeId) {
  const safeId = String(prototypeId).trim()
  if (!safeId || safeId === '.' || safeId === '..' || /[\\/\0]/.test(safeId)) {
    throw new Error(`Invalid prototype id: ${JSON.stringify(prototypeId)}`)
  }
  return safeId
}

function resolvePrototypeSource({ prototypeId, sourceDir, workspaceDir, baseCwd }) {
  if (sourceDir) {
    const abs = resolveTargetDir(sourceDir, { field: 'sourceDir', baseCwd, allowDefault: false })
    const st = lstatOrNull(abs)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Prototype sourceDir must be a real directory: ${abs}`)
    }
    return { dir: abs, id: prototypeId || basename(abs), explicitWorkspaceDir: null }
  }
  if (!prototypeId) {
    throw new Error('graduate requires either a prototype <id> or --source <dir>')
  }
  const hasExplicitWorkspace = typeof workspaceDir === 'string' && workspaceDir.trim().length > 0
  const ws = resolveTargetDir(workspaceDir, { field: 'workspaceDir', baseCwd, allowDefault: true })
  const safeId = assertSafePrototypeId(prototypeId)
  const prototypesRoot = join(ws, CREATED_PLUGINS_DIR)
  assertContainedRealDir(ws, prototypesRoot, CREATED_PLUGINS_DIR)
  const dir = resolve(join(prototypesRoot, safeId))
  if (lstatOrNull(dir) === null) {
    throw new Error(
      `Prototype "${safeId}" not found under ${CREATED_PLUGINS_DIR} (run \`graduate --list\` to discover prototypes)`,
    )
  }
  assertContainedRealDir(ws, dir, `Prototype "${safeId}"`)
  return { dir, id: safeId, explicitWorkspaceDir: hasExplicitWorkspace ? ws : null }
}

/** 双向强制校验毕业目标与原型目录/交付包严格不相交（禁同目录、子目录、祖先目录与符号链接别名；--force 亦不可绕过）。 */
export function assertGraduationDestinationDisjoint(destRoot, protoDir, packageDir) {
  assertDestinationRootSafe(destRoot)
  const destInfo = canonicalizeWithMissingTail(destRoot)
  const protoInfo = canonicalizeWithMissingTail(protoDir)
  const pkgInfo = canonicalizeWithMissingTail(packageDir)
  const overlaps =
    isSameOrSubpath(protoInfo.resolved, destInfo.resolved) ||
    isSameOrSubpath(pkgInfo.resolved, destInfo.resolved) ||
    isSameOrSubpath(destInfo.resolved, protoInfo.resolved) ||
    isSameOrSubpath(destInfo.resolved, pkgInfo.resolved)
  if (overlaps) {
    throw new Error(
      'Graduation destination must be a new directory disjoint from the prototype directory (never overwrite, nest inside, or enclose prototype, even with --force)',
    )
  }
}

function migratePrototypeFile(
  sf,
  { pkgBuilt, patchRel, migratedPatch, oldPkgName, newPkgName, needles, clientRelPaths },
) {
  const scanResidual = (text) =>
    needles.length > 0 ? scanUnresolvedReferences(sf.rel, text, needles) : []

  if (sf.rel === 'package.json') {
    return {
      write: { path: sf.rel, operation: 'merge', content: pkgBuilt.content },
      file: buildFileChange({ path: sf.rel, operation: 'merge', content: pkgBuilt.content }),
      unresolved: scanResidual(pkgBuilt.content),
      conflicts: [],
    }
  }
  if (sf.rel === patchRel && migratedPatch) {
    return {
      write: { path: sf.rel, operation: 'merge', content: migratedPatch.content },
      file: buildFileChange({ path: sf.rel, operation: 'merge', content: migratedPatch.content }),
      unresolved: scanResidual(migratedPatch.content),
      conflicts: [],
    }
  }
  const ext = extname(sf.rel).toLowerCase()
  if (!TEXT_EXTS.has(ext)) {
    const buf = readFileSync(sf.abs)
    return {
      write: { path: sf.rel, operation: 'create', encoding: 'buffer', content: buf },
      file: { path: sf.rel, operation: 'create', bytes: buf.length },
      unresolved: [],
      conflicts: [],
    }
  }
  let text = readFileSync(sf.abs, 'utf8')
  let operation = 'create'
  const conflicts = []
  if (clientRelPaths.has(sf.rel)) {
    const mod = migrateModuleLoaderId(text, oldPkgName, newPkgName)
    text = mod.content
    if (mod.changed) operation = 'merge'
    if (mod.unmigratedLoaderCall && oldPkgName !== newPkgName) {
      conflicts.push({
        path: sf.rel,
        reason: `client-module-loader-not-migrated: client entry invokes window.__ModuleLoader__.load() with unmigratable "${oldPkgName}" id; update id to "${newPkgName}" manually`,
        fatal: true,
      })
    }
  }
  return {
    write: { path: sf.rel, operation, content: text },
    file: buildFileChange({ path: sf.rel, operation, content: text }),
    unresolved: scanResidual(text),
    conflicts,
  }
}

function appendGraduateCompanionFiles({
  existingRelSet,
  newPkgName,
  sourceId,
  oldPkgName,
  profile,
  writes,
  files,
}) {
  const addTextFile = (path, content) => {
    writes.push({ path, operation: 'create', content })
    files.push(buildFileChange({ path, operation: 'create', content }))
  }
  if (!existingRelSet.has('README.md')) {
    const readme = [
      `# ${newPkgName}`,
      '',
      `Graduated from DSH Create Mode prototype \`${sourceId}\` (\`${oldPkgName || 'unknown'}\`).`,
      '',
      '## Next Steps',
      '',
      '```bash',
      'pnpm install',
      'npx dsh-plugin-toolchain verify --dir . --unit --load',
      'npx dsh-plugin-publish-check check --dir . --pack',
      '```',
      '',
    ].join('\n')
    addTextFile('README.md', readme)
  }
  if (!existingRelSet.has('.gitignore')) {
    addTextFile('.gitignore', 'node_modules/\n.tmp/\n*.log\n')
  }
  if (profile !== 'e2e') return
  if (!existingRelSet.has('dsh-e2e.config.mjs') && !existingRelSet.has('e2e.config.mjs')) {
    addTextFile('dsh-e2e.config.mjs', renderMinimalE2eConfig())
  }
  if (!existingRelSet.has('e2e/smoke.spec.mjs')) {
    addTextFile('e2e/smoke.spec.mjs', renderMinimalE2eSpec())
  }
}

const RUNTIME_JS_EXTS = new Set(['.js', '.mjs', '.cjs'])

function resolveDeclaredExportTarget(exp) {
  if (typeof exp === 'string') return exp
  if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
    for (const key of ['import', 'default', 'node', 'browser', 'module']) {
      if (typeof exp[key] === 'string') return exp[key]
    }
  }
  return null
}

function sanitizeBundleRelPath(rawTarget) {
  if (typeof rawTarget !== 'string') return null
  const clean = rawTarget.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!clean || clean.includes('\0') || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) {
    return null
  }
  const parts = clean.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return null
  return clean
}

function resolvePrototypePatchRel(oldPkg, deliveryLayout, prototypeId) {
  const raw = oldPkg.dsh?.bundle?.patch
  if (deliveryLayout === 'bundle') {
    const norm = sanitizeBundleRelPath(raw)
    if (norm !== 'cordis.patch.yml') {
      throw new Error(
        `Cannot graduate prototype "${prototypeId}": 0.4.0 bundle requires dsh.bundle.patch to be "./cordis.patch.yml"`,
      )
    }
    return 'cordis.patch.yml'
  }
  if (raw === undefined || raw === null) return 'cordis.patch.yml'
  const norm = sanitizeBundleRelPath(raw)
  if (!norm) {
    throw new Error(
      `Cannot graduate prototype "${prototypeId}": package.json#dsh.bundle.patch must be a safe relative path inside bundle`,
    )
  }
  return norm
}

function assertRequiredBundleFiles(packageDir, oldPkg, prototypeId, deliveryLayout) {
  const patchRel = resolvePrototypePatchRel(oldPkg, deliveryLayout, prototypeId)
  const patchPath = resolve(join(packageDir, patchRel))
  const realPkgDir = realpathSync(packageDir)
  const patchSt = lstatOrNull(patchPath)
  if (!patchSt || patchSt.isSymbolicLink() || !patchSt.isFile()) {
    throw new Error(
      `Cannot graduate prototype "${prototypeId}": required ${patchRel} is missing or not a regular file`,
    )
  }
  if (!isSameOrSubpath(realPkgDir, realpathSync(patchPath))) {
    throw new Error(`Cannot graduate prototype "${prototypeId}": ${patchRel} escapes bundle`)
  }
  return patchRel
}

function resolveSubpathEntry(oldPkg, specifier, oldPkgName) {
  const isRoot = !oldPkgName || specifier === oldPkgName
  const subKey = isRoot ? '.' : `./${specifier.slice(oldPkgName.length + 1)}`
  if (oldPkg.exports === undefined) {
    if (isRoot) {
      return typeof oldPkg.main === 'string' && oldPkg.main.trim()
        ? { raw: oldPkg.main, fieldLabel: 'package.json#main' }
        : { raw: './index.js', fieldLabel: 'package.json#main' }
    }
    return { raw: subKey, fieldLabel: `package.json#exports[${JSON.stringify(subKey)}]` }
  }
  const expVal =
    typeof oldPkg.exports === 'string'
      ? isRoot
        ? oldPkg.exports
        : null
      : oldPkg.exports && typeof oldPkg.exports === 'object'
        ? resolveDeclaredExportTarget(oldPkg.exports[subKey])
        : null
  return { raw: expVal, fieldLabel: `package.json#exports[${JSON.stringify(subKey)}]` }
}

function validateBuiltEntryTarget({ raw, fieldLabel, existingRelSet, conflicts, seenKeys }) {
  const dedupeKey = `${fieldLabel}:${raw || 'missing'}`
  if (seenKeys.has(dedupeKey)) return
  seenKeys.add(dedupeKey)
  if (!raw) {
    conflicts.push({
      path: fieldLabel,
      reason: `Missing built JavaScript entry declaration for ${fieldLabel}`,
      fatal: true,
    })
    return
  }
  const safeRel = sanitizeBundleRelPath(raw)
  if (!safeRel) {
    conflicts.push({
      path: fieldLabel,
      reason: `${fieldLabel} must be a safe relative path inside the prototype bundle`,
      fatal: true,
    })
    return
  }
  if (!RUNTIME_JS_EXTS.has(extname(safeRel).toLowerCase())) {
    conflicts.push({
      path: safeRel,
      reason: `Declared runtime entry "${safeRel}" (${fieldLabel}) must be a built JavaScript file (.js/.mjs/.cjs)`,
      fatal: true,
    })
    return
  }
  if (!existingRelSet.has(safeRel)) {
    conflicts.push({
      path: safeRel,
      reason: `Declared runtime entry "${safeRel}" (${fieldLabel}) is missing from prototype bundle`,
      fatal: true,
    })
  }
}

function checkDeclaredEntriesConflicts({
  oldPkg,
  oldPkgName,
  deliveryLayout,
  existingRelSet,
  sourceInsertRows,
}) {
  const conflicts = []
  const seenKeys = new Set()
  const ownInsertNames = (sourceInsertRows || [])
    .map((r) => r?.name)
    .filter(
      (n) =>
        typeof n === 'string' &&
        (!oldPkgName || n === oldPkgName || n.startsWith(`${oldPkgName}/`)),
    )
  for (const spec of ownInsertNames) {
    const resolved = resolveSubpathEntry(oldPkg, spec, oldPkgName)
    validateBuiltEntryTarget({ ...resolved, existingRelSet, conflicts, seenKeys })
  }
  if (ownInsertNames.length === 0) {
    const rootResolved = resolveSubpathEntry(oldPkg, oldPkgName || '.', oldPkgName)
    if (
      oldPkg.exports !== undefined ||
      oldPkg.main !== undefined ||
      !existingRelSet.has('index.js')
    ) {
      validateBuiltEntryTarget({ ...rootResolved, existingRelSet, conflicts, seenKeys })
    }
  }
  if (oldPkg.dsh?.client !== undefined) {
    const expClient =
      oldPkg.exports && typeof oldPkg.exports === 'object'
        ? resolveDeclaredExportTarget(oldPkg.exports['./client'])
        : null
    const raw =
      deliveryLayout === 'bundle'
        ? expClient
        : expClient || (typeof oldPkg.dsh.client === 'string' ? oldPkg.dsh.client : './client.js')
    validateBuiltEntryTarget({
      raw,
      fieldLabel: 'package.json#exports["./client"]',
      existingRelSet,
      conflicts,
      seenKeys,
    })
  }
  return conflicts
}

function prepareGraduateContext({
  prototypeId,
  sourceDir,
  workspaceDir,
  targetDir,
  name,
  profile,
  baseCwd,
}) {
  assertValidProfile(profile, BOOTSTRAP_PROFILES)
  const resolvedSource = resolvePrototypeSource({ prototypeId, sourceDir, workspaceDir, baseCwd })
  const protoInfo = inspectPrototypeDir(resolvedSource.dir, resolvedSource.id)
  if (protoInfo.invalidReason || protoInfo.deliveryLayout === 'broken-bundle') {
    throw new Error(
      `Cannot graduate prototype "${resolvedSource.id}": ${protoInfo.invalidReason || 'broken bundle layout'}`,
    )
  }
  const packageDir = protoInfo.packageDir
  const oldPkg = readJsonOrNull(join(packageDir, 'package.json'))
  if (!oldPkg) {
    throw new Error(`Prototype "${resolvedSource.id}" does not contain a valid package.json`)
  }
  const patchRel = assertRequiredBundleFiles(
    packageDir,
    oldPkg,
    resolvedSource.id,
    protoInfo.deliveryLayout,
  )
  const oldPkgName = typeof oldPkg.name === 'string' ? oldPkg.name : null
  const defaultNewName = normalizeBundleId(resolvedSource.id).toLowerCase()
  const newPkgName = validatePackageName(name || `dsh-${defaultNewName}`)
  const newBundleId = normalizeBundleId(newPkgName)
  const destRoot = resolveTargetDir(targetDir || `./${newBundleId}`, {
    field: 'dir',
    baseCwd,
    allowDefault: false,
  })
  assertGraduationDestinationDisjoint(destRoot, resolvedSource.dir, packageDir)
  return {
    resolvedSource,
    packageDir,
    patchRel,
    protoInfo,
    oldPkg,
    oldPkgName,
    newPkgName,
    newBundleId,
    destRoot,
  }
}

function collectDestinationConflicts(destRoot, writes, force) {
  const conflicts = []
  for (const w of writes) {
    const symHit = findSymlinkInTargetTree(destRoot, w.path)
    if (symHit) {
      conflicts.push({
        path: w.path,
        reason: 'Destination path traverses or targets a symbolic link (blocked even with --force)',
        fatal: true,
      })
      continue
    }
    const typeConflict = checkTargetTypeConflict(destRoot, w.path)
    if (typeConflict) {
      conflicts.push(typeConflict)
      continue
    }
    const hardlinkConflict = checkHardlinkConflict(destRoot, w.path)
    if (hardlinkConflict) {
      conflicts.push(hardlinkConflict)
      continue
    }
    if (!force && lstatOrNull(join(destRoot, w.path)) !== null) {
      conflicts.push({
        path: w.path,
        reason:
          w.path === 'package.json'
            ? 'Destination already contains an existing package.json (choose a clean directory or pass --force)'
            : 'Destination file already exists (choose a clean directory or pass --force)',
      })
    }
  }
  return conflicts
}

function collectPatchIncompleteReasons(v, rawPatch, oldPkgName) {
  const reasons = []
  if (v.unmigratableRows?.length > 0) {
    reasons.push('contains block-scalar or unmigratable id/name entries')
  }
  if (v.remainingOldRows?.length > 0) {
    reasons.push(
      `unmigrated insert row name(s): ${v.remainingOldRows.map((r) => `#${r.index}`).join(', ')}`,
    )
  }
  if (v.remainingOldIdRows?.length > 0) {
    reasons.push(
      `unmigrated insert row id(s): ${v.remainingOldIdRows.map((r) => `#${r.index}`).join(', ')}`,
    )
  }
  if (!v.parsed && rawPatch.includes(oldPkgName)) {
    reasons.push('patch structure could not be reliably parsed for full-row verification')
  } else if (v.nonConfigResidual) {
    reasons.push(`non-config section still references "${oldPkgName}"`)
  }
  return reasons
}

function checkPatchMigrationCompleteness(
  rawPatch,
  migratedPatch,
  oldPkgName,
  newPkgName,
  patchRel,
) {
  if (!rawPatch || !migratedPatch || !oldPkgName || oldPkgName === newPkgName) return []
  const reasons = collectPatchIncompleteReasons(migratedPatch.verified || {}, rawPatch, oldPkgName)
  if (reasons.length === 0) return []
  return [
    {
      path: patchRel,
      reason: `${patchRel} migration incomplete (${reasons.join('; ')}); update ${patchRel} manually`,
      fatal: true,
    },
  ]
}

function buildGraduateRecommendedCommand({
  sourceDir,
  resolvedSource,
  newPkgName,
  destRoot,
  profile,
  force = false,
}) {
  const argv = ['npx', 'dsh-plugin-toolchain', 'graduate']
  if (sourceDir || String(resolvedSource.id || '').startsWith('-')) {
    argv.push('--source', resolvedSource.dir)
  } else {
    argv.push(resolvedSource.id)
    if (resolvedSource.explicitWorkspaceDir) {
      argv.push('--workspace', resolvedSource.explicitWorkspaceDir)
    }
  }
  argv.push('--name', newPkgName, '--dir', destRoot, '--profile', profile)
  if (force) argv.push('--force')
  return { recommendedArgv: argv, recommendedCommand: formatShellCommand(argv) }
}

function migrateAllSourceFiles(sourceFiles, opts) {
  const writes = []
  const files = []
  const unresolvedReferences = []
  const fileMigrationConflicts = []
  for (const sf of sourceFiles) {
    const res = migratePrototypeFile(sf, opts)
    writes.push(res.write)
    files.push(res.file)
    if (res.unresolved.length > 0) unresolvedReferences.push(...res.unresolved)
    if (res.conflicts?.length > 0) fileMigrationConflicts.push(...res.conflicts)
  }
  return { writes, files, unresolvedReferences, fileMigrationConflicts }
}

function makePrototypeTargetGuard(protoDir, packageDir) {
  const protoReal = realpathSync(protoDir)
  const pkgReal = realpathSync(packageDir)
  return (destFilePath, relPath) => {
    const targetCanon = canonicalizeWithMissingTail(destFilePath).resolved
    if (isSameOrSubpath(protoReal, targetCanon) || isSameOrSubpath(pkgReal, targetCanon)) {
      throw new Error(
        `Refusing to write "${relPath}" inside prototype directory (blocked even with --force)`,
      )
    }
  }
}

/**
 * 纯只读规划 `graduate`（零磁盘写入，不改原原型、不改真实 profile）。
 */
export function planGraduate({
  prototypeId,
  sourceDir,
  workspaceDir,
  targetDir,
  name,
  profile = 'minimal',
  force = false,
  baseCwd = null,
} = {}) {
  const {
    resolvedSource,
    packageDir,
    patchRel,
    protoInfo,
    oldPkg,
    oldPkgName,
    newPkgName,
    newBundleId,
    destRoot,
  } = prepareGraduateContext({
    prototypeId,
    sourceDir,
    workspaceDir,
    targetDir,
    name,
    profile,
    baseCwd,
  })

  const sourceFiles = collectSourceFiles(packageDir)
  const materializedLinks = sourceFiles
    .filter((f) => Boolean(f.materializedFromSymlink))
    .map((f) => f.rel)
  const existingRelSet = new Set(sourceFiles.map((f) => f.rel))
  const e2eConfigName = existingRelSet.has('dsh-e2e.config.mjs')
    ? 'dsh-e2e.config.mjs'
    : existingRelSet.has('e2e.config.mjs')
      ? 'e2e.config.mjs'
      : 'dsh-e2e.config.mjs'
  const rawPatch = readFileTextSafe(join(packageDir, patchRel))
  const migratedPatch =
    rawPatch !== null ? migrateCordisPatch(rawPatch, oldPkgName, newPkgName, newBundleId) : null
  const rowIdMap = migratedPatch ? migratedPatch.rowIdMap : {}
  const needles = [oldPkgName, ...Object.keys(rowIdMap)].filter(Boolean)
  const pkgBuilt = buildGraduatedPackageJson(oldPkg, newPkgName, profile, {
    e2eConfigName,
    force,
  })
  const clientRelPaths = resolveClientEntryRelPaths(oldPkg)
  const { writes, files, unresolvedReferences, fileMigrationConflicts } = migrateAllSourceFiles(
    sourceFiles,
    { pkgBuilt, patchRel, migratedPatch, oldPkgName, newPkgName, needles, clientRelPaths },
  )

  appendGraduateCompanionFiles({
    existingRelSet,
    newPkgName,
    sourceId: resolvedSource.id,
    oldPkgName,
    profile,
    writes,
    files,
  })

  const conflicts = [
    ...checkDeclaredEntriesConflicts({
      oldPkg,
      oldPkgName,
      deliveryLayout: protoInfo.deliveryLayout,
      existingRelSet,
      sourceInsertRows: migratedPatch?.sourceInsertRows || [],
    }),
    ...collectDestinationConflicts(destRoot, writes, force),
    ...checkPatchMigrationCompleteness(rawPatch, migratedPatch, oldPkgName, newPkgName, patchRel),
    ...fileMigrationConflicts,
  ]
  const warnings = buildGraduateWarnings(oldPkg, protoInfo, unresolvedReferences, {
    materializedLinks,
    force,
  })
  const cmdInfo = buildGraduateRecommendedCommand({
    sourceDir,
    resolvedSource,
    newPkgName,
    destRoot,
    profile,
    force,
  })
  return {
    ok: conflicts.length === 0,
    kind: 'graduate',
    source: packageDir,
    deliveryLayout: protoInfo.deliveryLayout,
    prototypeId: resolvedSource.id,
    target: destRoot,
    oldPackageName: oldPkgName,
    packageName: newPkgName,
    bundleId: newBundleId,
    rowIdMap,
    profile,
    sourceComplete: protoInfo.sourceComplete,
    buildReproducible: protoInfo.buildReproducible,
    originalPrototypePreserved: true,
    liveProfileUnchanged: true,
    publishingDisabled: true,
    files,
    dependencies: pkgBuilt.dependencies,
    preservedScripts: pkgBuilt.preservedScripts,
    preservedDevDependencies: pkgBuilt.preservedDevDependencies,
    warnings,
    conflicts,
    unresolvedReferences,
    nextSteps: [
      formatShellCommand(['cd', destRoot]),
      'pnpm install',
      ...(unresolvedReferences.length > 0
        ? [`Review ${unresolvedReferences.length} unresolved identity reference(s) before release`]
        : []),
      'npx dsh-plugin-toolchain verify --dir . --unit --load',
      'npx dsh-plugin-publish-check check --dir . --pack',
    ],
    recommendedArgv: cmdInfo.recommendedArgv,
    recommendedCommand: cmdInfo.recommendedCommand,
    _writes: writes,
    _verifyDestination: (target) =>
      assertGraduationDestinationDisjoint(target, resolvedSource.dir, packageDir),
    _verifyWriteTarget: makePrototypeTargetGuard(resolvedSource.dir, packageDir),
  }
}

export function applyGraduate(options = {}) {
  const plan = planGraduate(options)
  if (options.dryRun) return toPublicProjectPlan({ ...plan, dryRun: true, applied: false })
  return applyProjectPlan(plan, { dryRun: false, force: Boolean(options.force) })
}
