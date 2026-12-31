// @ts-check
// 隔离目录路径守卫、所有权 marker 与受审安全删除原语。
// 本文件是 dsh-isolated-env 内唯一允许直接调用 rm / unlink / rmdir 的模块。
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

/** 我们自己的临时目录前缀（sweep 只清这些，绝不碰 DSH 自身的 dsh-acl/dsh-spill 等）。 */
export const OWN_PREFIXES = ['dsh-isolated-env-', 'dsh-e2e-stdio-']

/** 临时 home 命名格式：`<包名前缀>-tmptest-<kind>-<随机后缀>`（kind 如 web / stdio）。 */
export const TMP_HOME_PACKAGE = 'dsh-isolated-env'

export const SLOT_DIR = join(tmpdir(), 'dsh-e2e-slots')
export const HOME_OWNER_MARKER = '.dsh-isolated-env-owner.json'
const HOME_OWNER_FORMAT_VERSION = 1

/** @type {Promise<{name:string, version:string}> | undefined} */
let homeOwnerPackagePromise

/** 路径归一（Windows 大小写不敏感；统一分隔符；去尾斜杠，保留盘符根），用于比较。 */
export function normHome(p) {
  const abs = resolve(String(p))
  const root = parse(abs).root
  const trimmed = abs.length > root.length ? abs.replace(/[\\/]+$/, '') : abs
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** 判定 ancestor 是否等于或包含 target（用于拦截用户目录/盘符根等高危路径）。 */
export function isSameOrAncestor(candidate, protectedPath) {
  if (!candidate || !protectedPath) return false
  if (candidate === protectedPath) return true
  const sep = process.platform === 'win32' ? '\\' : '/'
  const prefix = candidate.endsWith(sep) ? candidate : candidate + sep
  return protectedPath.startsWith(prefix)
}

/**
 * 强校验隔离 home 路径：严禁等于或包含用户主目录、APPDATA、LOCALAPPDATA、临时根目录、盘符根或当前工作目录。
 * 根因防护：PowerShell 中 `$home` 与内置只读变量 `$HOME` 冲突会静默回落到真实用户目录。
 */
export function assertSafeHome(home) {
  if (!home || typeof home !== 'string' || !home.trim()) {
    throw new Error('非法的隔离 home 路径：不能为空')
  }
  const abs = resolve(home)
  const root = parse(abs).root
  const key = normHome(abs)
  if (key === normHome(root)) {
    throw new Error(`拒绝使用盘符/文件系统根目录作为隔离 home：${abs}`)
  }
  const protectedDirs = [
    ['os.homedir()', os.homedir()],
    ['USERPROFILE', process.env.USERPROFILE],
    ['HOME', process.env.HOME],
    ['APPDATA', process.env.APPDATA],
    ['LOCALAPPDATA', process.env.LOCALAPPDATA],
    ['process.cwd()', process.cwd()],
  ]
  for (const [label, raw] of protectedDirs) {
    if (!raw) continue
    const pKey = normHome(raw)
    if (isSameOrAncestor(key, pKey)) {
      throw new Error(
        `拒绝使用高危路径作为隔离 home（命中 ${label}=${raw}）：${abs}。` +
          `提示：在 PowerShell 中严禁使用 $home 变量名（会与只读内置变量 $HOME 冲突），请改用 $e2eHome 或留空让工具自动创建并清理临时目录。`,
      )
    }
  }
  for (const rawTmp of [tmpdir(), process.env.TEMP, process.env.TMP]) {
    if (rawTmp && key === normHome(rawTmp)) {
      throw new Error(
        `拒绝直接使用系统临时根目录作为隔离 home：${abs}（请使用子目录或留空自动创建）`,
      )
    }
  }
  return abs
}

/** 只读判定：是否 dry-run（仅打印将删内容，不真删）。 */
export function isDryRunEnabled() {
  return process.env.DSH_E2E_DRY_RUN === '1'
}

/**
 * 只清理本函数自建的临时 home；调用方传入的 home 永不删除（避免误删真实/预热 home）。
 * @param {{ ownHome?: boolean, keepHome?: boolean }} [opts]
 */
export function shouldRemoveHome({ ownHome, keepHome } = {}) {
  return Boolean(ownHome) && !keepHome
}

/**
 * 删除前的硬位置断言：只允许删除「我们自己 mkdtemp 建在系统临时目录下、且带本库前缀」的目录。
 * 任何一条不满足立即抛错（fail-loud），绝不进入删除。
 * @returns {string} 规范化后的绝对路径
 */
export function assertDeletableHome(dir) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) {
    throw new Error('拒绝删除：隔离 home 路径为空')
  }
  const abs = resolve(dir)
  const root = parse(abs).root
  if (normHome(abs) === normHome(root)) {
    throw new Error(`拒绝删除：不能是盘符/文件系统根目录 → ${abs}`)
  }
  for (const raw of [
    os.homedir(),
    process.env.USERPROFILE,
    process.env.HOME,
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    process.cwd(),
  ]) {
    if (raw && isSameOrAncestor(normHome(abs), normHome(raw))) {
      throw new Error(`拒绝删除：目标是受保护目录的祖先或本身（${raw}）→ ${abs}`)
    }
  }
  if (normHome(dirname(abs)) !== normHome(tmpdir())) {
    throw new Error(`拒绝删除：目录不在系统临时根目录下（父目录=${dirname(abs)}）→ ${abs}`)
  }
  const base = basename(abs)
  if (!OWN_PREFIXES.some((p) => base.startsWith(p))) {
    throw new Error(`拒绝删除：目录名不带本库前缀（${OWN_PREFIXES.join(' / ')}）→ ${abs}`)
  }
  return abs
}

/** 包元数据在同一进程只读一次；并发 createTempHome 也共享同一个 Promise。 */
function loadHomeOwnerPackage() {
  if (!homeOwnerPackagePromise) {
    homeOwnerPackagePromise = readFile(new URL('../package.json', import.meta.url), 'utf8').then(
      (raw) => JSON.parse(raw),
    )
  }
  return homeOwnerPackagePromise
}

/** 新库创建 home 时写入的所有权凭据；含创建者 PID（兼容无 pid 旧格式）与包版本。 */
async function writeHomeOwnerMarker(dir) {
  const pkg = await loadHomeOwnerPackage()
  const marker = {
    formatVersion: HOME_OWNER_FORMAT_VERSION,
    uuid: randomUUID(),
    pid: process.pid,
    createdAt: new Date().toISOString(),
    packageName: pkg.name,
    packageVersion: pkg.version,
  }
  await writeFile(join(dir, HOME_OWNER_MARKER), JSON.stringify(marker, null, 2), { flag: 'wx' })
}

export function isValidHomeOwnerMarker(marker) {
  if (!marker || marker.formatVersion !== HOME_OWNER_FORMAT_VERSION) return false
  if (marker.packageName !== TMP_HOME_PACKAGE) return false
  if (typeof marker.packageVersion !== 'string' || !marker.packageVersion) return false
  const uuidOk =
    typeof marker.uuid === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(marker.uuid)
  const dateOk =
    typeof marker.createdAt === 'string' && Number.isFinite(Date.parse(marker.createdAt))
  const pidOk = marker.pid === undefined || (Number.isInteger(marker.pid) && marker.pid > 0)
  return uuidOk && dateOk && pidOk
}

/** 读取并校验 home marker；无 pid 的旧格式 marker 仍判有效，pid 非法值判 invalid。 */
export async function readHomeOwnerMarker(dir) {
  let raw
  try {
    raw = await readFile(join(dir, HOME_OWNER_MARKER), 'utf8')
  } catch (e) {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') {
      return { state: 'missing', marker: null }
    }
    return { state: 'invalid', marker: null }
  }
  try {
    const marker = JSON.parse(raw)
    return isValidHomeOwnerMarker(marker)
      ? { state: 'valid', marker }
      : { state: 'invalid', marker: null }
  } catch {
    return { state: 'invalid', marker: null }
  }
}

/** missing 可由显式 legacy 入口处理；invalid 永远失败关闭，不能把坏 marker 当作无主旧目录。 */
async function homeOwnerMarkerState(dir) {
  return (await readHomeOwnerMarker(dir)).state
}

async function assertRemovableMarker(abs, allowLegacyUnowned) {
  const markerState = await homeOwnerMarkerState(abs)
  if (markerState === 'invalid') {
    throw new Error(`拒绝删除：home 所有权 marker 损坏或不受支持 → ${abs}`)
  }
  if (markerState === 'missing' && !allowLegacyUnowned) {
    throw new Error(
      `拒绝删除：home 缺少 ${HOME_OWNER_MARKER}；旧目录只能经显式 legacy 清理 → ${abs}`,
    )
  }
}

/** 列出目录条目预览（最多 8 项）；空目录显示“空”。 */
function previewEntries(names) {
  if (!names.length) return '空'
  return names.slice(0, 8).join(', ') + (names.length > 8 ? ', …' : '')
}

function errMsg(err) {
  return (err && err.message) || String(err)
}

/** 根目录删除失败且目录仍在时，写回原 owner marker 并显式上报恢复失败；仅 ENOENT 视为目录已消失。 */
async function restoreOwnerMarkerIfPresent(abs, markerPath, savedMarkerRaw, writeFileFn, statFn) {
  if (savedMarkerRaw === null) return null
  try {
    await statFn(abs)
  } catch (stErr) {
    if (stErr && /** @type {NodeJS.ErrnoException} */ (stErr).code === 'ENOENT') return null
    console.error(
      `[cleanup][FAILED] ${abs} 核对目录状态以恢复 ${HOME_OWNER_MARKER} 失败: ${errMsg(stErr)}`,
    )
    return stErr
  }
  try {
    await writeFileFn(markerPath, savedMarkerRaw, 'utf8')
    return null
  } catch (restoreErr) {
    console.error(`[cleanup][FAILED] ${abs} 恢复 ${HOME_OWNER_MARKER} 失败: ${errMsg(restoreErr)}`)
    return restoreErr
  }
}

async function removeNonMarkerChildren(abs, names, rmFn) {
  let hasMarker = false
  let firstChildErr = null
  for (const name of names) {
    if (name === HOME_OWNER_MARKER) {
      hasMarker = true
      continue
    }
    try {
      await rmFn(join(abs, name), { recursive: true, force: true })
    } catch (e) {
      if (!firstChildErr) firstChildErr = e
    }
  }
  if (firstChildErr) throw firstChildErr
  return hasMarker
}

/** 先删除 owner marker 外的全部子条目，最后才删 marker 与根目录；遇 EBUSY 时保留或恢复所有权凭据。 */
async function removeHomeTreeOnce(abs, rmFn, { readFileFn, writeFileFn, statFn, savedMarkerRef }) {
  let names
  try {
    names = await readdir(abs)
  } catch (e) {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return
    throw e
  }
  const hasMarker = await removeNonMarkerChildren(abs, names, rmFn)
  const markerPath = join(abs, HOME_OWNER_MARKER)
  if (hasMarker) {
    if (savedMarkerRef.raw === null) {
      savedMarkerRef.raw = await readFileFn(markerPath, 'utf8')
    }
    await rmFn(markerPath, { force: true })
  }
  try {
    await rmFn(abs, { recursive: true, force: true })
  } catch (rootErr) {
    const restoreErr = await restoreOwnerMarkerIfPresent(
      abs,
      markerPath,
      savedMarkerRef.raw,
      writeFileFn,
      statFn,
    )
    if (restoreErr) {
      throw new Error(`${errMsg(rootErr)}; 恢复 ${HOME_OWNER_MARKER} 失败: ${errMsg(restoreErr)}`)
    }
    throw rootErr
  }
}

/**
 * 带重试地递归删除；Windows 先等句柄释放。失败打 [cleanup][FAILED] 但不抛（不中断流程）。
 * @param {string} abs
 * @param {{ rmFn?: any, readFileFn?: any, writeFileFn?: any, statFn?: any, delayMs?: number }} [opts]
 */
async function rmTreeWithRetry(
  abs,
  { rmFn = rm, readFileFn = readFile, writeFileFn = writeFile, statFn = stat, delayMs } = {},
) {
  const winWait = delayMs ?? 500
  const retryWait = delayMs ?? 300
  if (process.platform === 'win32' && winWait > 0) await new Promise((r) => setTimeout(r, winWait))
  const savedMarkerRef = { raw: null }
  const io = { readFileFn, writeFileFn, statFn, savedMarkerRef }
  let lastErr
  for (let i = 0; i < 3; i += 1) {
    try {
      await removeHomeTreeOnce(abs, rmFn, io)
      return { removed: true }
    } catch (e) {
      lastErr = e
      if (retryWait > 0) await new Promise((r) => setTimeout(r, retryWait))
    }
  }
  console.error(
    `[cleanup][FAILED] ${abs} 删除失败（已重试 3 次，保留现场未中断）: ${errMsg(lastErr)}`,
  )
  return { removed: false, error: errMsg(lastErr) }
}

async function inspectRemovableHomeDir(abs) {
  let info
  try {
    info = await lstat(abs)
  } catch (e) {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null
    throw e
  }
  if (info.isSymbolicLink()) {
    throw new Error(`拒绝删除：目标隔离 home 是符号链接（禁止跟随删除外部目标）→ ${abs}`)
  }
  if (!info.isDirectory()) {
    throw new Error(`拒绝删除：目标隔离 home 不是真实目录 → ${abs}`)
  }
  try {
    const entries = await readdir(abs, { withFileTypes: true })
    return entries.map((d) => d.name)
  } catch (e) {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null
    throw e
  }
}

/**
 * 安全删除一个隔离 home：先位置断言，再列出目录与验证所有权 marker，最后才删。
 * - 默认只删有效 marker；allowLegacyUnowned:true 仅放行无 marker 的旧目录，坏 marker 仍拒绝。
 * - 断言失败：抛错（fail-loud），不删；目录含 .git 同样拒绝。
 * - dry-run（DSH_E2E_DRY_RUN=1 或 dryRun:true）：只打印将删内容，不删。
 * - 真删失败：打 [cleanup][FAILED] 大声报错并返回失败，不静默吞、不中断流程。
 * @param {string} dir
 * @param {{ reason?: string, dryRun?: boolean, allowLegacyUnowned?: boolean, _rmFn?: any, _readFileFn?: any, _writeFileFn?: any, _statFn?: any, _delayMs?: number }} [opts]
 */
export async function safeRemoveHome(
  dir,
  {
    reason = 'cleanup',
    dryRun,
    allowLegacyUnowned = false,
    _rmFn = rm,
    _readFileFn = readFile,
    _writeFileFn = writeFile,
    _statFn = stat,
    _delayMs,
  } = {},
) {
  const abs = assertDeletableHome(dir)
  const useDry = dryRun === undefined ? isDryRunEnabled() : Boolean(dryRun)
  const names = await inspectRemovableHomeDir(abs)
  if (names === null) {
    return { removed: false, skipped: true, reason: 'missing', entries: [] }
  }
  if (names.includes('.git')) {
    throw new Error(`拒绝删除：目录含 .git（疑似非临时目录）→ ${abs}`)
  }
  await assertRemovableMarker(abs, allowLegacyUnowned)
  if (useDry) {
    console.log(
      `[cleanup][dry-run] 将删除 ${abs}（${names.length} 项：${previewEntries(names)}） reason=${reason}`,
    )
    return { removed: false, dryRun: true, entries: names }
  }
  const r = await rmTreeWithRetry(abs, {
    rmFn: _rmFn,
    readFileFn: _readFileFn,
    writeFileFn: _writeFileFn,
    statFn: _statFn,
    delayMs: _delayMs,
  })
  return { ...r, entries: names }
}

/**
 * 创建隔离临时 home：名字形如 `dsh-isolated-env-tmptest-<kind>-XXXX`，
 * 创建后立即用 assertDeletableHome 校验，保证“能建的一定能安全删”。
 * @param {string} kind 简短英文标识（web / stdio …）
 * @returns {Promise<string>} 新建目录的绝对路径
 */
export async function createTempHome(kind) {
  const tag = String(kind || '').trim()
  if (!/^[a-z][a-z0-9]*$/.test(tag)) {
    throw new Error(`拒绝创建临时 home：kind 必须是简短英文标识（如 web / stdio）→ ${kind}`)
  }
  const prefix = `${TMP_HOME_PACKAGE}-tmptest-${tag}-`
  if (!OWN_PREFIXES.some((p) => prefix.startsWith(p))) {
    throw new Error(
      `拒绝创建临时 home：前缀不在本库前缀范围内（${OWN_PREFIXES.join(' / ')}）→ ${prefix}`,
    )
  }
  const dir = await mkdtemp(join(tmpdir(), prefix))
  try {
    assertDeletableHome(dir)
    await writeHomeOwnerMarker(dir)
    return dir
  } catch (e) {
    await rmTreeWithRetry(dir)
    throw e
  }
}

/**
 * 删除 profile 内的一个链接/旧空占位目录。只允许 unlink 已确认的 symlink/junction；
 * 普通文件和非空真实目录拒绝，旧空目录只 rmdir，绝不 recursive。
 * 第二参可传已校验的 profile/home 根；目标必须严格位于其内。缺省仍限系统 tmpdir。
 */
export async function removeTempLink(linkPath, allowedRoot = tmpdir()) {
  if (!linkPath) return
  const abs = resolve(String(linkPath))
  const root = resolve(String(allowedRoot))
  if (normHome(abs) === normHome(root)) {
    throw new Error(`拒绝删除链接：目标不能是允许的根目录本身 → ${abs}`)
  }
  if (!isSameOrAncestor(normHome(root), normHome(abs))) {
    throw new Error(`拒绝删除链接：不在允许的 profile/home 根内（${root}）→ ${abs}`)
  }
  let info
  try {
    info = await lstat(abs)
  } catch (e) {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return
    throw e
  }

  const [realRoot, realParent] = await Promise.all([realpath(root), realpath(dirname(abs))])
  if (!isSameOrAncestor(normHome(realRoot), normHome(realParent))) {
    throw new Error(`拒绝删除链接：真实父目录越过允许的根（${realRoot}）→ ${realParent}`)
  }
  if (info.isSymbolicLink()) {
    await unlink(abs)
    return
  }
  if (info.isDirectory()) {
    const entries = await readdir(abs)
    if (entries.length) throw new Error(`拒绝删除链接：目标是非空真实目录 → ${abs}`)
    await rmdir(abs)
    return
  }
  throw new Error(`拒绝删除链接：目标不是 symlink/junction 或旧空占位目录 → ${abs}`)
}

/** 内部受审删除：仅允许删除 SLOT_DIR 下已重命名旁路的 slot-* 或 user-homes.json.lock.* 目录。 */
export async function removeMovedAsideSlotDir(asideDir) {
  const abs = resolve(String(asideDir))
  const slotRoot = resolve(SLOT_DIR)
  const base = basename(abs)
  if (normHome(dirname(abs)) !== normHome(slotRoot)) {
    throw new Error(`拒绝删除旁路槽目录：不在 ${slotRoot} 下 → ${abs}`)
  }
  if (!base.startsWith('slot-') && !base.startsWith('user-homes.json.lock.')) {
    throw new Error(`拒绝删除旁路槽目录：名称不匹配本库锁/槽前缀 → ${abs}`)
  }
  await rm(abs, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
}

/** 内部受审删除：仅允许删除 SLOT_DIR 内的单个 *.tmp 临时文件（非递归）。 */
export async function removeSlotTempFile(tmpFile) {
  const abs = resolve(String(tmpFile))
  const slotRoot = resolve(SLOT_DIR)
  if (!isSameOrAncestor(normHome(slotRoot), normHome(abs)) || !abs.endsWith('.tmp')) {
    throw new Error(`拒绝删除非槽临时文件 → ${abs}`)
  }
  await rm(abs, { force: true })
}
