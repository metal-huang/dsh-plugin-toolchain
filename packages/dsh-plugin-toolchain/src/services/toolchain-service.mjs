// 共享业务服务（ToolchainService）：CLI、Agent Tool 与 Client UI 共用同一套底层逻辑
//（遵循官方 references/user-actions.md "One operation, two callers"）。
// 安全边界：
// 1. 为 UI 维护不透明的 workspaceId / projectId 注册表，浏览器绝不直接传任意磁盘路径、profileDir 或 dshCli；
// 2. 所有静态检查零目标代码执行，报告显式标注 networkUsed / targetCodeExecuted / dependencyScanComplete；
// 3. 近期报告采用有界内存环形缓存（上限 20 条），不落盘、不泄露绝对路径。

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { INTERNAL_KNOWN_WORKSPACE_ROOTS, redactHostPaths } from '../adapters/connection.mjs'
import { resolveExistingDshCli, runAsyncDsh } from '../async-proc.mjs'
import { planTierBootstrap } from '../bootstrap.mjs'
import { planCreate } from '../project/create.mjs'
import { CREATED_PLUGINS_DIR, listCreatedPrototypes, planGraduate } from '../project/graduate.mjs'
import {
  formatShellCommand,
  isSameOrSubpath,
  isSymlinkOrReparse,
  lstatOrNull,
  normalizePathForCompare,
  toPublicProjectPlan,
} from '../project/plan.mjs'
import {
  inspectPluginManifest,
  isFullAbsolutePath,
  runAuditPackage,
  runPreflight,
  runPublishCheck,
} from '../tools.mjs'
import {
  evaluatePluginDeclaredCompat,
  planVerification,
  summarizeReleaseReadiness,
} from '../verify/plan.mjs'

const MAX_RECENT_REPORTS = 20

function makeOpaqueId(prefix, absPath) {
  const hash = createHash('sha256')
    .update(normalizePathForCompare(absPath))
    .digest('hex')
    .slice(0, 10)
  return `${prefix}_${hash}`
}

function readPkgBasic(dir, realWs = null) {
  try {
    const pjPath = join(dir, 'package.json')
    const st = lstatOrNull(pjPath)
    if (!st || st.isSymbolicLink() || !st.isFile()) return null
    if (realWs && !isSameOrSubpath(realWs, realpathSync(pjPath))) return null
    const pkg = JSON.parse(readFileSync(pjPath, 'utf8'))
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return null
    return {
      name: typeof pkg.name === 'string' ? pkg.name : basename(dir),
      version: typeof pkg.version === 'string' ? pkg.version : null,
      isDshBundle: Boolean(pkg.dsh?.bundle?.patch),
    }
  } catch {
    return null
  }
}

function omitKeys(obj, keys) {
  const out = { ...obj }
  for (const k of keys) delete out[k]
  return out
}

function isDepsIncomplete(deps) {
  return Boolean(deps && (!deps.complete || deps.truncated || deps.errorCount > 0))
}

function hasNativeBinaries(report) {
  return (report.nativeBinaries?.length || 0) > 0 || (report.disguisedBinaries?.length || 0) > 0
}

function hasReviewFindings(report) {
  const findings = report.findings || []
  return findings.some(
    (f) => f.severity === 'high' || f.severity === 'critical' || f.severity === 'warn',
  )
}

function classifyAuditRisk(report) {
  if (!report) return 'error'
  const deps = report.transitiveInstallScripts
  if (isDepsIncomplete(deps)) return 'incomplete'
  if (hasNativeBinaries(report)) return 'native_code'
  if (hasReviewFindings(report) || !report.ok || (deps?.hitCount || 0) > 0) return 'review'
  return 'clean'
}

function resolveAuditPackageName(report) {
  if (typeof report?.packageName === 'string' && report.packageName.trim()) {
    return report.packageName.trim()
  }
  if (typeof report?.name === 'string' && report.name.trim()) return report.name.trim()
  return null
}

function resolveAuditSpec(report, pkgName) {
  return pkgName && report.version ? `${pkgName}@${report.version}` : report.target
}

function extractAuditMetrics(report) {
  const arrLen = (v) => (Array.isArray(v) ? v.length : 0)
  return {
    fileCount: Number(report.fileCount) || 0,
    unpackedBytes: Number(report.unpackedBytes) || 0,
    nativeBinaryCount: arrLen(report.nativeBinaries),
    disguisedBinaryCount: arrLen(report.disguisedBinaries),
    wasmCount: arrLen(report.wasmFiles),
    findingCount: arrLen(report.findings),
  }
}

function normalizeAuditEnvelope(report, { source }) {
  const deps = report.transitiveInstallScripts || null
  const dependencyScanComplete = deps ? !isDepsIncomplete(deps) : null
  const publish = report.publishCheck || {}
  const packageName = resolveAuditPackageName(report)
  return {
    ok: Boolean(report.ok),
    source,
    packageName,
    resolvedVersion: report.version || null,
    resolvedSpec: resolveAuditSpec(report, packageName),
    networkUsed: source === 'registry',
    targetCodeExecuted: false,
    dependencyScanComplete,
    risk: classifyAuditRisk(report),
    ...extractAuditMetrics(report),
    findings: (report.findings || []).slice(0, 40),
    publishErrors: publish.errors || [],
    publishWarnings: publish.warnings || [],
    transitiveInstallScripts: deps,
    summary: report.summary,
    auditedAt: new Date().toISOString(),
  }
}

function isPhysicalDirectory(dirPath) {
  const st = lstatOrNull(dirPath)
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory())
}

function isContainedRealSubdir(realWs, candidateDir) {
  const st = lstatOrNull(candidateDir)
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false
  try {
    return isSameOrSubpath(realWs, realpathSync(candidateDir))
  } catch {
    return false
  }
}

function discoverProjectsUnderWorkspace(wsDir) {
  const projects = []
  const seen = new Set()
  let realWs
  try {
    realWs = realpathSync(wsDir)
  } catch {
    return projects
  }
  const addCandidate = (dir, relLabel) => {
    try {
      const abs = resolve(dir)
      const key = normalizePathForCompare(abs)
      if (seen.has(key)) return
      const info = readPkgBasic(abs, realWs)
      if (!info) return
      seen.add(key)
      projects.push({
        projectId: makeOpaqueId('proj', abs),
        workspaceId: makeOpaqueId('ws', wsDir),
        label: relLabel,
        name: info.name,
        version: info.version,
        isDshBundle: info.isDshBundle,
        _absDir: abs,
      })
    } catch {}
  }

  addCandidate(wsDir, '.')
  const packagesDir = join(wsDir, 'packages')
  if (isContainedRealSubdir(realWs, packagesDir)) {
    try {
      for (const ent of readdirSync(packagesDir, { withFileTypes: true })) {
        try {
          if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue
          const child = join(packagesDir, ent.name)
          if (!isContainedRealSubdir(realWs, child)) continue
          addCandidate(child, `packages/${ent.name}`)
        } catch {}
      }
    } catch {}
  }
  return projects
}

function resolveTrustedInstalledBundleDir(profileDir, bundleName) {
  if (!profileDir || typeof bundleName !== 'string' || !bundleName.trim()) return null
  const clean = bundleName.trim()
  if (clean.includes('..') || clean.includes('\\') || clean.startsWith('/')) return null
  const parts = clean.split('/')
  if (parts.length > 2 || parts.some((p) => !p || p === '.' || p === '..')) return null
  const candidate = resolve(join(profileDir, 'node_modules', ...parts))
  const nmRoot = resolve(join(profileDir, 'node_modules'))
  if (!candidate.toLowerCase().startsWith(nmRoot.toLowerCase())) return null
  return existsSync(join(candidate, 'package.json')) ? candidate : null
}

function buildRelativeVerifyCommands(label) {
  const dirArg = label && label !== '.' ? label : '.'
  const base = ['npx', 'dsh-plugin-toolchain', 'verify', '--dir', dirArg]
  return {
    static: formatShellCommand(base),
    unitAndLoad: formatShellCommand([...base, '--unit', '--load']),
    e2e: formatShellCommand([...base, '--e2e']),
  }
}

function redactNextStepsFolder(steps, folder) {
  const safeCd = formatShellCommand(['cd', `./${folder}`])
  return (steps || []).map((line) => (line.startsWith('cd ') ? safeCd : line))
}

function buildInspectProjectReport({ proj, runtimeVersion, dshCli }) {
  const dir = proj._absDir
  const manifest = inspectPluginManifest(dir)
  const declaredCompat = evaluatePluginDeclaredCompat(dir, runtimeVersion)
  const publish = runPublishCheck({ dir, pack: false })
  const preflight = runPreflight({ dir })
  const verifyPlan = planVerification({ dir, stages: ['static', 'unit', 'load'], dshCli })
  const release = summarizeReleaseReadiness(publish)
  const relCommands = buildRelativeVerifyCommands(proj.label)
  const ok =
    manifest.issues.length === 0 &&
    release.blockingCount === 0 &&
    preflight.ok &&
    declaredCompat.status !== 'failed'

  return {
    ok,
    projectId: proj.projectId,
    label: proj.label,
    name: manifest.name || proj.name,
    version: manifest.version || proj.version,
    targetCodeExecuted: false,
    checks: {
      structure: {
        status: manifest.issues.length === 0 ? 'passed' : 'failed',
        issues: manifest.issues,
        hasBundlePatch: Boolean(manifest.hasBundle && manifest.patchPath),
        hasClient: manifest.hasClient,
      },
      declaredCompat,
      releaseReadiness: release.summary,
      preflight: {
        status: preflight.checked ? (preflight.ok ? 'passed' : 'failed') : 'skipped',
        problemCount: preflight.problemCount,
        problems: preflight.problems,
      },
      verification: {
        status: 'skipped',
        unitTestCount: verifyPlan.stages.unit.testFileCount,
        loadReady: verifyPlan.stages.load.ready,
        recommendedCommand: relCommands.unitAndLoad,
      },
    },
    checkedAt: new Date().toISOString(),
  }
}

const SAFE_FOLDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function resolveDirectSubfolder(wsAbsDir, { targetName, fallbackName, fallbackDefault }) {
  let folder
  if (targetName !== undefined && targetName !== null) {
    if (typeof targetName !== 'string') {
      throw new Error('targetName must be a simple direct subdirectory name')
    }
    const raw = targetName.trim()
    if (
      !raw ||
      raw === '.' ||
      raw === '..' ||
      raw.includes('/') ||
      raw.includes('\\') ||
      raw.includes('\0') ||
      !SAFE_FOLDER_RE.test(raw)
    ) {
      throw new Error(
        `Invalid targetName ${JSON.stringify(targetName)}: must be a simple direct subdirectory name`,
      )
    }
    folder = raw
  } else {
    const derived = String(fallbackName || fallbackDefault)
      .split('/')
      .pop()
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .replace(/^[.-]+/, '')
    folder = derived && SAFE_FOLDER_RE.test(derived) ? derived : 'dsh-plugin'
  }
  const dest = resolve(join(wsAbsDir, folder))
  if (normalizePathForCompare(dirname(dest)) !== normalizePathForCompare(wsAbsDir)) {
    throw new Error('targetName must resolve to a direct subdirectory inside the workspace')
  }
  return { folder, dest }
}

const LOCAL_DEP_SPEC_RE = /^(?:file|link|portal):/i

function sanitizeDependencyVersion(version) {
  const raw = String(version ?? '')
  if (
    LOCAL_DEP_SPEC_RE.test(raw) ||
    isFullAbsolutePath(raw, 'win32') ||
    isFullAbsolutePath(raw, 'linux')
  ) {
    return '<local-path>'
  }
  return raw
}

function toUiProjectPlanResponse(plan, { ws, folder, source, recommendedArgv }) {
  return {
    ok: Boolean(plan.ok),
    kind: plan.kind,
    workspaceId: ws.workspaceId,
    workspaceLabel: ws.label,
    source,
    deliveryLayout: plan.deliveryLayout,
    target: `${ws.label}/${folder}`,
    prototypeId: plan.prototypeId,
    oldPackageName: plan.oldPackageName,
    packageName: plan.packageName,
    bundleId: plan.bundleId,
    template: plan.template,
    profile: plan.profile,
    files: (plan.files || []).map((f) => ({
      path: f.path,
      operation: f.operation,
      bytes: f.bytes,
    })),
    dependencies: (plan.dependencies || []).map((d) => ({
      name: d.name,
      version: sanitizeDependencyVersion(d.version),
      section: d.section,
      operation: d.operation,
    })),
    warnings: (plan.warnings || []).map((w) => ({
      code: w.code,
      detail: redactHostPaths(w.detail, [ws._absDir]),
    })),
    conflicts: (plan.conflicts || []).map((c) => ({
      path: redactHostPaths(c.path, [ws._absDir]),
      reason: redactHostPaths(c.reason, [ws._absDir]),
      ...(c.fatal ? { fatal: true } : {}),
    })),
    unresolvedReferences: (plan.unresolvedReferences || []).map((u) => ({
      file: u.file,
      line: u.line,
      token: u.token,
    })),
    nextSteps: redactNextStepsFolder(plan.nextSteps, folder),
    recommendedArgv,
    recommendedCommand: formatShellCommand(recommendedArgv),
  }
}

function resolveWorkspaceTarget(reg, workspaceId, { targetName, fallbackName, fallbackDefault }) {
  const ws = reg.wsById.get(workspaceId)
  if (!ws) throw new Error(`Unknown or unauthorized workspaceId: ${JSON.stringify(workspaceId)}`)
  return {
    ws,
    ...resolveDirectSubfolder(ws._absDir, { targetName, fallbackName, fallbackDefault }),
  }
}

function buildUiInitPlanResponse(proj, raw, profile) {
  const files = [
    ...(raw.packageJsonChanged ? [{ path: 'package.json', operation: 'merge', bytes: 0 }] : []),
    ...(raw.filesToCreate || []).map((f) => ({ path: f.path, operation: 'create', bytes: 0 })),
  ]
  const dependencies = [
    ...Object.entries(raw.addedDevDependencies || {}).map(([depName, ver]) => ({
      name: depName,
      version: sanitizeDependencyVersion(ver),
      section: 'devDependencies',
      operation: 'add',
    })),
    ...Object.entries(raw.skippedDevDependencies || {}).map(([depName, ver]) => ({
      name: depName,
      version: sanitizeDependencyVersion(ver),
      section: 'devDependencies',
      operation: 'preserve',
    })),
  ]
  const recommendedArgv = [
    'npx',
    'dsh-plugin-toolchain',
    'init',
    '--dir',
    proj.label,
    '--profile',
    profile,
  ]
  return {
    ok: true,
    kind: 'init',
    projectId: proj.projectId,
    target: proj.label,
    profile: raw.profile,
    files,
    dependencies,
    warnings: [],
    conflicts: [],
    recommendedArgv,
    recommendedCommand: formatShellCommand(recommendedArgv),
  }
}

function buildProjectPlanForRegistry(reg, params) {
  const { action, workspaceId, projectId, name, template, prototypeId, targetName } = params
  const profile = params.profile || 'minimal'
  if (action === 'create') {
    const { ws, folder, dest } = resolveWorkspaceTarget(reg, workspaceId, {
      targetName,
      fallbackName: name,
      fallbackDefault: 'my-dsh-plugin',
    })
    const plan = toPublicProjectPlan(
      planCreate({
        dir: dest,
        name: name || folder,
        template: template || 'host-tool',
        profile,
      }),
    )
    const recommendedArgv = [
      'npx',
      'dsh-plugin-toolchain',
      'create',
      plan.packageName,
      '--dir',
      `./${folder}`,
      '--template',
      plan.template,
      '--profile',
      profile,
    ]
    return toUiProjectPlanResponse(plan, { ws, folder, source: null, recommendedArgv })
  }
  if (action === 'graduate') {
    const { ws, folder, dest } = resolveWorkspaceTarget(reg, workspaceId, {
      targetName,
      fallbackName: name,
      fallbackDefault: `dsh-${prototypeId || 'plugin'}`,
    })
    const plan = toPublicProjectPlan(
      planGraduate({
        prototypeId,
        workspaceDir: ws._absDir,
        targetDir: dest,
        name: name || undefined,
        profile,
      }),
    )
    const source =
      plan.deliveryLayout === 'bundle'
        ? `${ws.label}/${CREATED_PLUGINS_DIR}/${prototypeId}/bundle`
        : `${ws.label}/${CREATED_PLUGINS_DIR}/${prototypeId}`
    const recommendedArgv = String(plan.prototypeId || '').startsWith('-')
      ? [
          'npx',
          'dsh-plugin-toolchain',
          'graduate',
          '--source',
          `./${CREATED_PLUGINS_DIR}/${plan.prototypeId}`,
          '--name',
          plan.packageName,
          '--dir',
          `./${folder}`,
          '--profile',
          profile,
        ]
      : [
          'npx',
          'dsh-plugin-toolchain',
          'graduate',
          plan.prototypeId,
          '--name',
          plan.packageName,
          '--dir',
          `./${folder}`,
          '--profile',
          profile,
        ]
    return toUiProjectPlanResponse(plan, { ws, folder, source, recommendedArgv })
  }
  if (action === 'init') {
    const proj = reg.projById.get(projectId)
    if (!proj) throw new Error(`Unknown or unauthorized projectId: ${JSON.stringify(projectId)}`)
    const raw = planTierBootstrap({ dir: proj._absDir, profile })
    return buildUiInitPlanResponse(proj, raw, profile)
  }
  throw new Error(`Unsupported project plan action: ${JSON.stringify(action)}`)
}

function tryBuildWorkspaceEntry(item, seen) {
  try {
    if (typeof item !== 'string' || !item.trim() || !isFullAbsolutePath(item)) return null
    const abs = resolve(item)
    const key = normalizePathForCompare(abs)
    if (seen.has(key) || !isPhysicalDirectory(abs)) return null
    seen.add(key)
    const protoRoot = join(abs, CREATED_PLUGINS_DIR)
    const hasCreatedPrototypes = Boolean(
      existsSync(protoRoot) && !isSymlinkOrReparse(protoRoot) && isPhysicalDirectory(protoRoot),
    )
    return {
      workspaceId: makeOpaqueId('ws', abs),
      label: basename(abs) || abs,
      hasCreatedPrototypes,
      _absDir: abs,
    }
  } catch {
    return null
  }
}

function buildWorkspaceRegistry(allowedWorkspaces, getAuthorizedWorkspaces) {
  const raw = []
  if (Array.isArray(allowedWorkspaces)) raw.push(...allowedWorkspaces)
  if (typeof getAuthorizedWorkspaces === 'function') {
    try {
      const dynamic = getAuthorizedWorkspaces()
      if (Array.isArray(dynamic)) raw.push(...dynamic)
    } catch {}
  }
  const seen = new Set()
  const workspaces = []
  for (const item of raw) {
    const entry = tryBuildWorkspaceEntry(item, seen)
    if (entry) workspaces.push(entry)
  }
  const wsById = new Map()
  const projById = new Map()
  const publicProjects = []
  for (const ws of workspaces) {
    wsById.set(ws.workspaceId, ws)
    try {
      for (const proj of discoverProjectsUnderWorkspace(ws._absDir)) {
        projById.set(proj.projectId, proj)
        publicProjects.push(omitKeys(proj, ['_absDir']))
      }
    } catch {}
  }
  return {
    workspaces: workspaces.map((ws) => omitKeys(ws, ['_absDir'])),
    projects: publicProjects,
    wsById,
    projById,
  }
}

async function runAuditTarget({
  profileDir,
  packageSpec,
  bundleName,
  depsTree,
  timeoutMs,
  signal,
  fetchImpl,
  registry,
}) {
  const netOpts = {
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(registry ? { registry } : {}),
  }
  if (bundleName) {
    const localDir = resolveTrustedInstalledBundleDir(profileDir, bundleName)
    if (localDir) {
      return {
        source: 'local',
        rawReport: await runAuditPackage({
          dir: localDir,
          depsTree,
          timeoutMs,
          signal,
          ...netOpts,
        }),
      }
    }
    return {
      source: 'registry',
      rawReport: await runAuditPackage({
        packageSpec: bundleName,
        depsTree,
        timeoutMs,
        signal,
        ...netOpts,
      }),
    }
  }
  if (!packageSpec) throw new Error('auditPackage requires packageSpec or bundleName')
  return {
    source: 'registry',
    rawReport: await runAuditPackage({ packageSpec, depsTree, timeoutMs, signal, ...netOpts }),
  }
}

/**
 * 创建受控的 ToolchainService 实例。
 */
export function createToolchainService({
  allowedWorkspaces = [],
  profileDir = null,
  dshCli = null,
  getAuthorizedWorkspaces = null,
  fetchImpl = null,
  registry = null,
} = {}) {
  const recentReports = []
  const auditCacheByPackage = new Map()
  let cachedRuntimeVersion = undefined

  function pushRecent(entry) {
    recentReports.unshift(entry)
    if (recentReports.length > MAX_RECENT_REPORTS) recentReports.length = MAX_RECENT_REPORTS
  }

  const cachedRoots = new Set(
    (Array.isArray(allowedWorkspaces) ? allowedWorkspaces : []).filter(
      (p) => typeof p === 'string' && p.trim().length > 0,
    ),
  )

  function buildRegistry() {
    const reg = buildWorkspaceRegistry(allowedWorkspaces, getAuthorizedWorkspaces)
    for (const ws of reg.wsById.values()) cachedRoots.add(ws._absDir)
    return reg
  }

  async function detectRuntimeVersionOnce(signal) {
    if (cachedRuntimeVersion !== undefined) return cachedRuntimeVersion
    const cliInfo = resolveExistingDshCli(dshCli)
    if (!cliInfo.found || !cliInfo.cli) {
      cachedRuntimeVersion = null
      return null
    }
    try {
      const r = await runAsyncDsh(cliInfo.cli, ['--version'], { timeoutMs: 6000, signal })
      cachedRuntimeVersion = r.status === 0 ? r.stdout.trim().split(/\r?\n/)[0] || null : null
    } catch {
      cachedRuntimeVersion = null
    }
    return cachedRuntimeVersion
  }

  return {
    [INTERNAL_KNOWN_WORKSPACE_ROOTS]() {
      return [...cachedRoots]
    },

    getOverview() {
      const reg = buildRegistry()
      return {
        ok: true,
        workspaces: reg.workspaces,
        projects: reg.projects,
        recentReports: [...recentReports],
        cachedPackages: [...auditCacheByPackage.keys()],
      }
    },

    getCachedAudit(packageName) {
      if (typeof packageName !== 'string') return null
      return auditCacheByPackage.get(packageName.trim()) || null
    },

    async auditPackage({
      packageSpec,
      bundleName,
      depsTree = false,
      timeoutMs = 30000,
      signal,
    } = {}) {
      const { source, rawReport } = await runAuditTarget({
        profileDir,
        packageSpec,
        bundleName,
        depsTree: Boolean(depsTree),
        timeoutMs,
        signal,
        fetchImpl,
        registry,
      })
      const envelope = normalizeAuditEnvelope(rawReport, { source })
      if (envelope.packageName) auditCacheByPackage.set(envelope.packageName, envelope)
      pushRecent({
        kind: 'audit',
        label: envelope.resolvedSpec || packageSpec || bundleName,
        risk: envelope.risk,
        ok: envelope.ok,
        source: envelope.source,
        auditedAt: envelope.auditedAt,
      })
      return envelope
    },

    async inspectProject({ projectId, signal } = {}) {
      const reg = buildRegistry()
      const proj = reg.projById.get(projectId)
      if (!proj) throw new Error(`Unknown or unauthorized projectId: ${JSON.stringify(projectId)}`)
      const runtimeVersion = await detectRuntimeVersionOnce(signal)
      const report = buildInspectProjectReport({ proj, runtimeVersion, dshCli })
      pushRecent({
        kind: 'project',
        label: `${report.name || proj.label}@${report.version || '-'}`,
        risk: report.ok ? 'clean' : 'review',
        ok: report.ok,
        source: 'local',
        auditedAt: report.checkedAt,
      })
      return report
    },

    listPrototypes({ workspaceId } = {}) {
      const reg = buildRegistry()
      const ws = reg.wsById.get(workspaceId)
      if (!ws)
        throw new Error(`Unknown or unauthorized workspaceId: ${JSON.stringify(workspaceId)}`)
      const listing = listCreatedPrototypes({ workspaceDir: ws._absDir })
      return {
        ok: true,
        workspaceId: ws.workspaceId,
        workspaceLabel: ws.label,
        exists: listing.exists,
        prototypes: listing.prototypes.map((p) => omitKeys(p, ['dir', 'packageDir'])),
      }
    },

    planProject(params = {}) {
      return buildProjectPlanForRegistry(buildRegistry(), params)
    },

    planVerification({ projectId, stages = ['static', 'unit', 'load'] } = {}) {
      const reg = buildRegistry()
      const proj = reg.projById.get(projectId)
      if (!proj) throw new Error(`Unknown or unauthorized projectId: ${JSON.stringify(projectId)}`)
      const plan = planVerification({ dir: proj._absDir, stages, dshCli })
      const safeLoad = omitKeys(plan.stages.load, ['dshCli'])
      return {
        ...plan,
        projectId: proj.projectId,
        label: proj.label,
        resolvedDir: proj.label,
        stages: { ...plan.stages, load: safeLoad },
        recommendedCommands: buildRelativeVerifyCommands(proj.label),
      }
    },
  }
}
