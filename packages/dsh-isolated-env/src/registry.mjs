// @ts-check
// 用户 home 跨进程持久化登记表与原子锁（保证调用方指定或保留的 home 永不被 sweep 删除）。
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertSafeHome, normHome, removeSlotTempFile, SLOT_DIR } from './safe-fs.mjs'
import {
  moveOwnedDirectoryAside,
  pidAlive,
  readOwner,
  validOwnerPid,
  validTokenOwner,
} from './slots.mjs'

/** 调用方显式指定的 home（DSH_E2E_HOME / opts.home）：属用户资产，sweep 永不删除。 */
const userProvidedHomes = new Set()

/** 用户 home 的全局登记文件：跨进程共享，保证"调用方指定的 home 永不删除"在任何进程都成立。 */
const USER_HOMES_FILE = join(SLOT_DIR, 'user-homes.json')
const REGISTRY_LOCK_DIR = USER_HOMES_FILE + '.lock'
const REGISTRY_LOCK_TIMEOUT_MS = 10000
const REGISTRY_LOCK_STALE_MS = 30000

/** @type {Promise<void>} */
let userHomeWriteQueue = Promise.resolve()

/** 默认登记/读取仍执行高危断言；protectOnly 仅解析 realpath/缺失尾部，不改变登记语义。 */
export async function canonicalHomeKey(home, { protectOnly = false } = {}) {
  const safe = protectOnly ? resolve(home) : assertSafeHome(home)
  const missingTail = []
  let cursor = safe
  let canonical
  for (;;) {
    try {
      canonical = await realpath(cursor)
      break
    } catch (e) {
      if (!e || /** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e
      const parent = dirname(cursor)
      if (parent === cursor) throw e
      missingTail.push(basename(cursor))
      cursor = parent
    }
  }
  for (const part of missingTail.reverse()) canonical = join(canonical, part)
  if (!protectOnly) assertSafeHome(canonical)
  return normHome(canonical)
}

/** 读取全局登记的用户 home 集合（跨进程）。损坏文件必须让 sweep 失败，而不是当成空登记表继续删。 */
async function readUserHomes() {
  const out = new Set()
  try {
    const arr = JSON.parse(await readFile(USER_HOMES_FILE, 'utf8'))
    if (!Array.isArray(arr)) throw new Error('user-homes.json 的内容不是数组')
    for (const h of arr) out.add(await canonicalHomeKey(h))
  } catch (e) {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return out
    throw new Error(`读取用户 home 登记失败：${USER_HOMES_FILE}`, { cause: e })
  }
  return out
}

/** 有效活 PID 永不因年龄被抢；死 PID 立即回收，缺/坏 owner 只按目录年龄恢复。 */
async function reclaimStaleRegistryLock() {
  let owner = null
  try {
    owner = await readOwner(REGISTRY_LOCK_DIR)
  } catch {}
  if (validOwnerPid(owner)) {
    if (pidAlive(owner.pid)) return
    const token = validTokenOwner(owner) ? owner.token : null
    await moveOwnedDirectoryAside(REGISTRY_LOCK_DIR, 'stale', token)
    return
  }
  try {
    const st = await stat(REGISTRY_LOCK_DIR)
    if (Date.now() - st.mtimeMs <= REGISTRY_LOCK_STALE_MS) return
  } catch (e) {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return
    throw e
  }
  await moveOwnedDirectoryAside(REGISTRY_LOCK_DIR, 'stale', null)
}

/** 跨进程原子锁：mkdir 抢锁，owner 记录 pid/token，超时抛错，释放时只动自己的锁。 */
async function acquireRegistryLock() {
  await mkdir(SLOT_DIR, { recursive: true })
  const deadline = Date.now() + REGISTRY_LOCK_TIMEOUT_MS
  for (;;) {
    const token = `${process.pid}-${randomUUID()}`
    try {
      await mkdir(REGISTRY_LOCK_DIR)
    } catch (e) {
      if (!e || /** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST') throw e
      await reclaimStaleRegistryLock()
      if (Date.now() >= deadline) {
        throw new Error(`等待用户 home 登记锁超时(${REGISTRY_LOCK_TIMEOUT_MS}ms)`)
      }
      await new Promise((r) => setTimeout(r, 25))
      continue
    }
    try {
      await writeFile(
        join(REGISTRY_LOCK_DIR, 'owner.json'),
        JSON.stringify({ pid: process.pid, at: Date.now(), token }),
        { flag: 'wx' },
      )
    } catch (e) {
      await moveOwnedDirectoryAside(REGISTRY_LOCK_DIR, 'create-failed', token)
        .then((done) => done || moveOwnedDirectoryAside(REGISTRY_LOCK_DIR, 'create-failed', null))
        .catch(() => {})
      throw e
    }
    return async () => {
      await moveOwnedDirectoryAside(REGISTRY_LOCK_DIR, 'released', token)
    }
  }
}

/** 持锁后重读再写；每次写入使用唯一 tmp，失败向调用方抛出并清理自己的 tmp。 */
async function persistUserHome(key) {
  const releaseLock = await acquireRegistryLock()
  const tmp = `${USER_HOMES_FILE}.${process.pid}.${randomUUID()}.tmp`
  try {
    const existing = await readUserHomes()
    if (existing.has(key)) return
    existing.add(key)
    await writeFile(tmp, JSON.stringify([...existing], null, 2))
    await rename(tmp, USER_HOMES_FILE)
  } catch (e) {
    await removeSlotTempFile(tmp).catch(() => {})
    throw e
  } finally {
    await releaseLock()
  }
}

/**
 * 把一个 home 永久登记为"用户资产"（跨进程生效）。
 * 已存在路径先 realpath，确保 junction/符号链接别名登记并保护真实目标；不存在路径仍按绝对路径登记。
 */
export async function registerUserHome(home) {
  if (!home) return
  const key = await canonicalHomeKey(home)
  userProvidedHomes.add(key)
  const writing = userHomeWriteQueue.then(() => persistUserHome(key))
  userHomeWriteQueue = writing.catch(() => {})
  return writing
}

/** 汇总本进程、跨进程登记与当前环境变量指向的用户资产。 */
export async function collectSweepUserHomes() {
  const userHomes = new Set(userProvidedHomes)
  for (const h of await readUserHomes()) userHomes.add(h)
  for (const v of [process.env.DSH_E2E_HOME, process.env.DSH_HOME]) {
    if (!v) continue
    userHomes.add(await canonicalHomeKey(v, { protectOnly: true }).catch(() => normHome(v)))
    try {
      await registerUserHome(v)
    } catch (e) {
      if (!String(e && /** @type {Error} */ (e).message).includes('拒绝使用')) throw e
    }
  }
  return userHomes
}
