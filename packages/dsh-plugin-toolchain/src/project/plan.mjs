// 统一工程变更计划（ProjectPlan）与受控落盘器：create / init / graduate 三条路径共享。
// 约束：纯静态规划零副作用；落盘时严格逐级 lstat 防符号链接/悬空链接/硬链接与路径逃逸、
// 拒绝静默覆盖已有文件、绝不修改原原型与真实 profile。

import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, normalize, posix, resolve, sep, win32 } from 'node:path'

export const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const SAFE_POSIX_ARG_RE = /^[A-Za-z0-9_./:@=-]+$/
const SAFE_WIN32_ARG_RE = /^[A-Za-z0-9_./:\\@=-]+$/

export function isCaseInsensitivePlatform(platform = process.platform) {
  return platform === 'win32' || platform === 'darwin'
}

export function normalizePathForCompare(targetPath, platform = process.platform) {
  const pathApi = platform === 'win32' ? win32 : posix
  const abs = platform === process.platform ? resolve(targetPath) : pathApi.resolve(targetPath)
  return isCaseInsensitivePlatform(platform) ? abs.toLowerCase() : abs
}

/** 精确判断 candidatePath 是否等同于或位于 parentDir 内（正确区分 `..draft` 等合法目录名）。 */
export function isSameOrSubpath(parentDir, candidatePath, platform = process.platform) {
  const pathApi = platform === 'win32' ? win32 : posix
  const parent = normalizePathForCompare(parentDir, platform)
  const child = normalizePathForCompare(candidatePath, platform)
  const rel = pathApi.relative(parent, child)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel)) return false
  return true
}

/** 平台感知 Shell 参数安全引用（禁止用 JSON.stringify 充当 shell 引用）。 */
export function formatShellArg(value, platform = process.platform) {
  const s = String(value ?? '')
  if (platform === 'win32') {
    if (s.length === 0) return '""'
    if (s.startsWith('@') || /[$`]/.test(s)) return `'${s.replace(/'/g, "''")}'`
    if (SAFE_WIN32_ARG_RE.test(s) && !s.endsWith('\\')) return s
    return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
  }
  if (s.length === 0) return "''"
  if (SAFE_POSIX_ARG_RE.test(s)) return s
  return `'${s.replace(/'/g, "'\\''")}'`
}

export function formatShellCommand(argv, platform = process.platform) {
  return (argv || []).map((token) => formatShellArg(token, platform)).join(' ')
}

/** 安全 lstat：不跟随符号链接；对不存在或无权限等文件系统错误返回 null，悬空链接仍返回 Stats。 */
export function lstatOrNull(filePath) {
  try {
    return lstatSync(filePath)
  } catch {
    return null
  }
}

export function isSymlinkOrReparse(filePath) {
  return Boolean(lstatOrNull(filePath)?.isSymbolicLink())
}

export function isHardlinkedFile(st) {
  return Boolean(st && st.isFile() && typeof st.nlink === 'number' && st.nlink > 1)
}

export function checkHardlinkConflict(destRoot, relPath) {
  const st = lstatOrNull(join(destRoot, relPath))
  if (!isHardlinkedFile(st)) return null
  return {
    path: relPath,
    reason:
      'Destination file is hard-linked (nlink > 1; blocked even with --force to prevent mutating linked files)',
    fatal: true,
  }
}

/**
 * 预检目标写入路径类型冲突（--force 亦不可绕过）：
 * - 中间父目录段若已存在且非目录（如普通文件挡路）直接阻断；
 * - 末端待写文件位置若已存在且非普通文件（如已有同名目录）直接阻断。
 */
export function checkTargetTypeConflict(destRoot, relPath) {
  const safeRel = assertSafeRelativePath(relPath)
  const parts = safeRel.split('/')
  let cursor = resolve(destRoot)
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = join(cursor, parts[i])
    const st = lstatOrNull(cursor)
    if (st === null) return null
    if (!st.isSymbolicLink() && !st.isDirectory()) {
      return {
        path: safeRel,
        reason: `Parent path segment "${parts.slice(0, i + 1).join('/')}" exists and is not a directory (blocked even with --force)`,
        fatal: true,
      }
    }
  }
  const finalSt = lstatOrNull(join(cursor, parts.at(-1)))
  if (finalSt !== null && !finalSt.isSymbolicLink() && !finalSt.isFile()) {
    return {
      path: safeRel,
      reason: 'Destination path exists and is not a regular file (blocked even with --force)',
      fatal: true,
    }
  }
  return null
}

/**
 * 规范化任意路径（含尚未创建的尾部路径段）：沿最深已存在祖先做 realpathSync 再拼回缺失尾部，
 * 以便准确识别 Windows 大小写变体与符号链接/junction 别名；若命中悬空符号链接则抛出明确错误。
 */
export function canonicalizeWithMissingTail(targetPath, { platform = process.platform } = {}) {
  const abs = resolve(targetPath)
  const missingTail = []
  let probe = abs
  while (true) {
    const st = lstatOrNull(probe)
    if (st !== null) {
      let realBase
      try {
        realBase = realpathSync(probe)
      } catch (err) {
        if (st.isSymbolicLink()) {
          throw new Error(`Path traverses a dangling symbolic link: ${probe}`)
        }
        throw err
      }
      const joined = missingTail.length > 0 ? join(realBase, ...missingTail.reverse()) : realBase
      return {
        canonical: normalizePathForCompare(joined, platform),
        resolved: joined,
        nearestExisting: probe,
        nearestIsSymlink: st.isSymbolicLink(),
      }
    }
    const parent = dirname(probe)
    if (parent === probe) {
      return {
        canonical: normalizePathForCompare(abs, platform),
        resolved: abs,
        nearestExisting: null,
        nearestIsSymlink: false,
      }
    }
    missingTail.push(probe.slice(parent.length).replace(/^[\\/]+/, ''))
    probe = parent
  }
}

/** 校验目标根目录自身及其最深已存在祖先均非符号链接/悬空链接（--force 亦不可绕过）。 */
export function assertDestinationRootSafe(destRoot) {
  const abs = resolve(destRoot)
  const st = lstatOrNull(abs)
  if (st !== null) {
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refusing to write to symbolic link destination root (blocked even with --force): ${abs}`,
      )
    }
    if (!st.isDirectory()) {
      throw new Error(`Destination root exists and is not a directory: ${abs}`)
    }
    return abs
  }
  const info = canonicalizeWithMissingTail(abs)
  if (info.nearestIsSymlink) {
    throw new Error(
      `Refusing to write through symbolic link ancestor "${info.nearestExisting}" (blocked even with --force)`,
    )
  }
  return abs
}

/** 沿 rootDir -> relPath 逐级 lstat，命中任意符号链接/悬空链接即返回该段路径。 */
export function findSymlinkInTargetTree(rootDir, relPath) {
  const absRoot = resolve(rootDir)
  if (isSymlinkOrReparse(absRoot)) return absRoot
  const safeRel = assertSafeRelativePath(relPath)
  let current = absRoot
  for (const seg of safeRel.split('/')) {
    current = join(current, seg)
    const st = lstatOrNull(current)
    if (st === null) return null
    if (st.isSymbolicLink()) return current
  }
  return null
}

export function sha256Text(content) {
  return createHash('sha256')
    .update(String(content ?? ''), 'utf8')
    .digest('hex')
}

export function validatePackageName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('Package name must be a non-empty string')
  }
  const trimmed = name.trim()
  if (trimmed.length > 214 || !PACKAGE_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid npm package name ${JSON.stringify(trimmed)} (expected lowercase npm name like "my-dsh-plugin" or "@scope/my-dsh-plugin")`,
    )
  }
  return trimmed
}

export function assertValidProfile(profile, allowedProfiles) {
  if (!allowedProfiles.includes(profile)) {
    throw new Error(
      `Invalid profile ${JSON.stringify(profile)} (expected: ${allowedProfiles.join(', ')})`,
    )
  }
}

export function checkDestPackageConflict(destRoot, force, reason) {
  const pkgPath = join(destRoot, 'package.json')
  const st = lstatOrNull(pkgPath)
  if (st === null) return []
  if (st.isSymbolicLink()) {
    return [
      {
        path: 'package.json',
        reason: 'Destination package.json is a symbolic link (blocked even with --force)',
        fatal: true,
      },
    ]
  }
  if (!st.isFile()) {
    return [
      {
        path: 'package.json',
        reason:
          'Destination package.json exists and is not a regular file (blocked even with --force)',
        fatal: true,
      },
    ]
  }
  if (isHardlinkedFile(st)) {
    return [
      {
        path: 'package.json',
        reason:
          'Destination package.json is hard-linked (nlink > 1; blocked even with --force to prevent mutating linked files)',
        fatal: true,
      },
    ]
  }
  return force ? [] : [{ path: 'package.json', reason }]
}

/** 校验相对路径安全：禁止绝对路径、.. 逃逸、空字节与反斜杠混淆。 */
export function assertSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) {
    throw new Error(`Invalid relative file path: ${JSON.stringify(relPath)}`)
  }
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (isAbsolute(norm) || /^[a-zA-Z]:/.test(norm)) {
    throw new Error(`Path must be relative: ${relPath}`)
  }
  const parts = norm.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`Unsafe relative path segment in: ${relPath}`)
  }
  return norm
}

/** 校验目标文件路径解析后仍严格位于 targetRoot 内（防符号链接/junction 逃逸）。 */
export function assertInsideRoot(rootDir, targetPath) {
  const absRoot = resolve(rootDir)
  const absTarget = resolve(targetPath)
  if (!isSameOrSubpath(absRoot, absTarget)) {
    throw new Error(`Path escapes target root: ${targetPath}`)
  }
  const rootSt = lstatOrNull(absRoot)
  if (rootSt !== null) {
    if (rootSt.isSymbolicLink()) {
      throw new Error(`Target root cannot be a symbolic link: ${absRoot}`)
    }
    const realRoot = realpathSync(absRoot)
    const info = canonicalizeWithMissingTail(absTarget)
    if (!isSameOrSubpath(realRoot, info.resolved)) {
      throw new Error(`Symlink/junction path escapes target root: ${targetPath}`)
    }
  }
  return absTarget
}

export function buildFileChange({ path, operation, content, note = null }) {
  const safePath = assertSafeRelativePath(path)
  const bytes = content !== undefined ? Buffer.byteLength(content, 'utf8') : 0
  return {
    path: safePath,
    operation,
    bytes,
    ...(content !== undefined ? { sha256: sha256Text(content) } : {}),
    ...(note ? { note } : {}),
  }
}

/** 剥离内部待写内容与校验回调，产出可安全返回给 CLI JSON / Agent Tool / UI 的只读计划对象。 */
export function toPublicProjectPlan(plan) {
  const copy = { ...plan }
  delete copy._writes
  delete copy._verifyDestination
  delete copy._verifyWriteTarget
  return copy
}

function precheckWriteTarget(root, item, verifyWriteTarget) {
  const safeRel = assertSafeRelativePath(item.path)
  if (findSymlinkInTargetTree(root, safeRel)) {
    throw new Error(
      `Refusing to write through symbolic link (blocked even with --force): ${safeRel}`,
    )
  }
  const typeConflict = checkTargetTypeConflict(root, safeRel)
  if (typeConflict) {
    throw new Error(`Refusing to write "${safeRel}": ${typeConflict.reason}`)
  }
  const dest = assertInsideRoot(root, join(root, normalize(safeRel.split('/').join(sep))))
  const existing = lstatOrNull(dest)
  if (isHardlinkedFile(existing)) {
    throw new Error(
      `Refusing to overwrite hard-linked destination file (nlink > 1, blocked even with --force): ${safeRel}`,
    )
  }
  if (typeof verifyWriteTarget === 'function') verifyWriteTarget(dest, safeRel)
  return { safeRel, dest, existing }
}

function applyOnePlanWrite(root, item, force, verifyWriteTarget) {
  const { safeRel, dest, existing } = precheckWriteTarget(root, item, verifyWriteTarget)
  if (item.operation === 'preserve') return { rel: safeRel, written: false }
  if (existing !== null && !force) {
    return { rel: safeRel, written: false }
  }
  mkdirSync(dirname(dest), { recursive: true })
  if (item.encoding === 'buffer' && Buffer.isBuffer(item.content)) {
    writeFileSync(dest, item.content)
  } else {
    writeFileSync(dest, String(item.content ?? ''), 'utf8')
  }
  return { rel: safeRel, written: true }
}

function assertExecutablePlan(plan, force) {
  const hasWrites = Array.isArray(plan?._writes)
  const expectedFiles = Array.isArray(plan?.files) ? plan.files.length : 0
  if (!hasWrites || (expectedFiles > 0 && plan._writes.length === 0)) {
    throw new Error(
      'applyProjectPlan requires an executable plan with internal _writes (do not pass a public plan from toPublicProjectPlan)',
    )
  }
  const conflicts = Array.isArray(plan.conflicts) ? plan.conflicts : []
  const fatalConflicts = conflicts.filter((c) => c?.fatal === true)
  if (fatalConflicts.length > 0) {
    const preview = fatalConflicts
      .slice(0, 5)
      .map((c) => `${c.path}: ${c.reason}`)
      .join('; ')
    throw new Error(`Project plan has ${fatalConflicts.length} blocking conflict(s): ${preview}`)
  }
  if (conflicts.length > 0 && !force) {
    const preview = conflicts
      .slice(0, 5)
      .map((c) => `${c.path}: ${c.reason}`)
      .join('; ')
    throw new Error(
      `Project plan has ${conflicts.length} conflict(s) (pass --force to overwrite): ${preview}`,
    )
  }
}

/**
 * 落盘执行 ExecutableProjectPlan：dryRun=true 不写任何字节；拒绝无 `_writes` 的公开只读计划，
 * 存在冲突且未 force 时在创建任何目标目录前直接拒绝；符号链接、硬链接与路径重叠任何时候都不可被 --force 绕过。
 */
export function applyProjectPlan(plan, { dryRun = false, force = false } = {}) {
  const publicPlan = toPublicProjectPlan(plan)
  if (dryRun) {
    return { ...publicPlan, dryRun: true, applied: false, writtenFiles: [], preservedFiles: [] }
  }
  assertExecutablePlan(plan, force)

  const root = assertDestinationRootSafe(plan.target)
  if (typeof plan._verifyDestination === 'function') plan._verifyDestination(root)
  for (const item of plan._writes) {
    precheckWriteTarget(root, item, plan._verifyWriteTarget)
  }
  mkdirSync(root, { recursive: true })
  const writtenFiles = []
  const preservedFiles = []

  for (const item of plan._writes) {
    const res = applyOnePlanWrite(root, item, force, plan._verifyWriteTarget)
    if (res.written) writtenFiles.push(res.rel)
    else preservedFiles.push(res.rel)
  }

  const verifiedCount = writtenFiles.filter((rel) => existsSync(join(root, rel))).length
  return {
    ...publicPlan,
    dryRun: false,
    applied: true,
    writtenFiles,
    preservedFiles,
    verifiedCount,
  }
}

export function readFileTextSafe(filePath) {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}
