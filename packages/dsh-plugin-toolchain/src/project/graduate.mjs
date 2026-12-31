// `graduate` 创造模式原型毕业器：将工作区 `.dsh-created-plugins/<id>` 中的官方原型无损导出为独立工程。
// 严格原则：
// 1. 只读取授权工作区的 `.dsh-created-plugins/`（逐级 containment 校验），绝不反向读写真实 profile 目录；
// 2. 绝不原地修改原原型，目标目录与源目录/子目录重叠或穿越符号链接时（含 --force）一律硬阻断；
// 3. 损坏的 0.4.0 `bundle/` 目录绝不静默退回外层草稿根；
// 4. 结构化迁移 JSON/流式/块状 `cordis.patch.yml` 及动态解析的 client 入口，未迁移成功则阻断；
// 5. 默认保持 private: true，绝不未经确认替作者选择 MIT 许可证。

import { readFileSync, realpathSync } from 'node:fs'
import { extname, join } from 'node:path'
import { normalizeBundleId } from 'dsh-plugin-scaffold-kit'
import { BOOTSTRAP_PROFILES, renderMinimalE2eConfig, renderMinimalE2eSpec } from '../bootstrap.mjs'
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
  lstatOrNull,
  readFileTextSafe,
  toPublicProjectPlan,
  validatePackageName,
} from './plan.mjs'
import {
  CREATED_PLUGINS_DIR,
  TEXT_EXTS,
  assertRequiredBundleFiles,
  buildGraduateWarnings,
  buildGraduatedPackageJson,
  checkDeclaredEntriesConflicts,
  checkPatchMigrationCompleteness,
  collectSourceFiles,
  inspectPrototypeDir,
  listCreatedPrototypes,
  readJsonOrNull,
  resolvePrototypePackageDir,
  resolvePrototypeSource,
  scanUnresolvedReferences,
} from './graduate-plan.mjs'

export { CREATED_PLUGINS_DIR, listCreatedPrototypes, resolvePrototypePackageDir }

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
