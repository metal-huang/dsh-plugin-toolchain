// @ts-check
// 跨进程 N 槽并发闸门与目录代际回收原语（零直接 fs.rm，回收一律经 safe-fs.mjs 受审接口）。
import { mkdir, mkdtemp, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { normHome, removeMovedAsideSlotDir, removeSlotTempFile, SLOT_DIR } from './safe-fs.mjs'

export { SLOT_DIR }

const SLOT_ORPHAN_AGE_MS = 60000

/** 本进程持有的槽 release 函数（用于稍后补登记 home）。 */
const activeReleases = new Set()

/** 默认槽位数：按 CPU 折算，最多 8；可用 DSH_E2E_MAX_PARALLEL 覆盖（0 = 不限制）。 */
export function defaultSlots() {
  const env = Number(process.env.DSH_E2E_MAX_PARALLEL)
  if (Number.isFinite(env) && env >= 0) return Math.floor(env)
  return Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)))
}

export function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function validOwnerPid(owner) {
  return Boolean(owner && Number.isFinite(owner.pid) && owner.pid > 0)
}

export function validTokenOwner(owner) {
  return Boolean(validOwnerPid(owner) && typeof owner.token === 'string' && owner.token)
}

export async function readOwner(dir) {
  return JSON.parse(await readFile(join(dir, 'owner.json'), 'utf8'))
}

/** 读取并核对目录代际；null token 拒绝任何可解析的活 PID，含无 token 旧格式。 */
async function matchesOwnerGeneration(dir, expectedToken) {
  let owner = null
  try {
    owner = await readOwner(dir)
  } catch (e) {
    if (!(e instanceof SyntaxError)) {
      return (
        expectedToken === null &&
        Boolean(e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT')
      )
    }
  }
  if (expectedToken === null) return !(validOwnerPid(owner) && pidAlive(owner.pid))
  return validTokenOwner(owner) && owner.token === expectedToken
}

/** Windows 瞬时占用时有限重试；成功 rename 才返回 true。 */
async function renameDirectoryAside(dir, aside) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await rename(dir, aside)
      return true
    } catch (e) {
      const code = e ? /** @type {NodeJS.ErrnoException} */ (e).code : undefined
      if (code === 'ENOENT') return false
      if (!code || !['EPERM', 'EBUSY'].includes(code) || attempt === 39) throw e
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  return false
}

/**
 * 槽与 registry 锁共用唯一的回收实现。先在原路径核对代际，再原子 rename 到唯一旁路；
 * 只有旁路目录会被删除，旧操作绝不能对换主后的原路径执行删除。
 */
export async function moveOwnedDirectoryAside(dir, kind, expectedToken) {
  if (!(await matchesOwnerGeneration(dir, expectedToken))) return false
  const aside = `${dir}.${kind}-${process.pid}-${randomUUID()}`
  if (!(await renameDirectoryAside(dir, aside))) return false
  await removeMovedAsideSlotDir(aside)
  return true
}

/** 回收一个"看起来被占"的槽。有效活 PID 永不被年龄驱逐；缺/坏 owner 只按年龄恢复。 */
async function reclaimStaleSlot(dir) {
  let owner
  try {
    owner = await readOwner(dir)
  } catch (e) {
    if (
      e &&
      /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT' &&
      !(await stat(dir).catch(() => null))
    ) {
      return false
    }
    owner = null
  }
  if (validOwnerPid(owner)) {
    if (pidAlive(owner.pid)) return false
    const token = validTokenOwner(owner) ? owner.token : null
    return moveOwnedDirectoryAside(dir, 'stale', token)
  }
  try {
    const st = await stat(dir)
    if (Date.now() - st.mtimeMs <= SLOT_ORPHAN_AGE_MS) return false
  } catch (e) {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return false
    throw e
  }
  return moveOwnedDirectoryAside(dir, 'stale', null)
}

/** 普通槽与 unlimited 槽共用的 owner/release；唯一目录都让 liveSlotHomes 能发现活跃 home。 */
async function createOwnedSlot(dir, home) {
  const token = randomUUID()
  try {
    await writeFile(
      join(dir, 'owner.json'),
      JSON.stringify({ pid: process.pid, at: Date.now(), home, token }),
      { flag: 'wx' },
    )
  } catch (e) {
    await moveOwnedDirectoryAside(dir, 'create-failed', token)
      .then((done) => done || moveOwnedDirectoryAside(dir, 'create-failed', null))
      .catch(() => {})
    throw e
  }
  const release = Object.assign(
    async () => {
      activeReleases.delete(release)
      await moveOwnedDirectoryAside(dir, 'released', token)
    },
    {
      slotDir: dir,
      /** @param {string} h */
      setHome: async (h) => {
        const ownerFile = join(dir, 'owner.json')
        const owner = await readOwner(dir)
        if (!validTokenOwner(owner) || owner.token !== token) {
          throw new Error(`拒绝更新已换主的并发槽：${dir}`)
        }
        const tmp = join(dir, `owner-${process.pid}-${randomUUID()}.tmp`)
        try {
          await writeFile(tmp, JSON.stringify({ ...owner, home: h }), { flag: 'wx' })
          const current = await readOwner(dir)
          if (!validTokenOwner(current) || current.token !== token) {
            throw new Error(`拒绝更新已换主的并发槽：${dir}`)
          }
          await rename(tmp, ownerFile)
        } catch (e) {
          await removeSlotTempFile(tmp).catch(() => {})
          throw e
        }
      },
    },
  )
  activeReleases.add(release)
  return release
}

/**
 * 抢一个槽（跨 worktree/跨项目全局有效）。返回 release()。超时报错。
 * `home` 会记进 owner.json，供跨进程 sweep 识别"这个槽正在用哪个 home"，避免误删在跑的实例。
 */
export async function acquireSlot({
  slots = defaultSlots(),
  timeoutMs = 600000,
  pollMs = 200,
  home = null,
} = {}) {
  await mkdir(SLOT_DIR, { recursive: true })
  if (!slots || slots <= 0) {
    const dir = await mkdtemp(join(SLOT_DIR, 'slot-unlimited-'))
    return createOwnedSlot(dir, home)
  }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    for (let i = 0; i < slots; i += 1) {
      const dir = join(SLOT_DIR, 'slot-' + i)
      try {
        await mkdir(dir)
      } catch (e) {
        if (!e || /** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST') throw e
        await reclaimStaleSlot(dir)
        continue
      }
      return createOwnedSlot(dir, home)
    }
    if (Date.now() > deadline) {
      throw new Error(
        `等待并发槽超时(${timeoutMs}ms, slots=${slots})；可用 DSH_E2E_MAX_PARALLEL 调整`,
      )
    }
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

/** 把真实 home 登记进**这一个**槽（只改自己，避免同进程多实例串写）。 */
export async function updateSlotHome(release, home) {
  if (release && typeof release.setHome === 'function') await release.setHome(home)
}

/** 读所有活槽登记的 home（跨进程）：用于 sweep 跳过正在被其它进程使用的 home。 */
export async function liveSlotHomes() {
  const out = new Set()
  try {
    for (const name of await readdir(SLOT_DIR)) {
      if (!name.startsWith('slot-')) continue
      try {
        const o = JSON.parse(await readFile(join(SLOT_DIR, name, 'owner.json'), 'utf8'))
        if (o.home && pidAlive(o.pid)) out.add(o.home)
      } catch {}
    }
  } catch {}
  return out
}

async function readResetSlotState(abs, name) {
  const dir = join(abs, name)
  let owner = null
  try {
    owner = await readOwner(dir)
  } catch {}
  return { name, dir, owner, live: validOwnerPid(owner) && pidAlive(owner.pid) }
}

async function reclaimResetSlot(state) {
  if (validOwnerPid(state.owner)) {
    const token = validTokenOwner(state.owner) ? state.owner.token : null
    return moveOwnedDirectoryAside(state.dir, 'reset-stale', token)
  }
  const st = await stat(state.dir).catch((e) => {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null
    throw e
  })
  if (!st || Date.now() - st.mtimeMs <= SLOT_ORPHAN_AGE_MS) return false
  return moveOwnedDirectoryAside(state.dir, 'reset-stale', null)
}

/** 只重置 slot-*；绝不删除 SLOT_DIR、用户登记、registry 锁或其临时文件。 */
export async function resetSlots() {
  const abs = resolve(SLOT_DIR)
  if (normHome(dirname(abs)) !== normHome(tmpdir()) || basename(abs) !== 'dsh-e2e-slots') {
    throw new Error(`拒绝重置：非预期并发槽目录 → ${abs}`)
  }
  let names
  try {
    names = (await readdir(abs)).filter((name) => name.startsWith('slot-'))
  } catch (e) {
    if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') {
      return { existed: false, dir: abs, scanned: 0, reclaimed: 0, retained: 0 }
    }
    throw e
  }
  const states = []
  for (const name of names) states.push(await readResetSlotState(abs, name))
  const live = states.filter((state) => state.live)
  if (live.length) {
    throw new Error(
      `拒绝重置：仍有活 PID 并发槽（${live.map((state) => `${state.name}:pid=${state.owner.pid}`).join(', ')}）`,
    )
  }

  let reclaimed = 0
  let retained = 0
  for (const state of states) {
    if (await reclaimResetSlot(state)) reclaimed += 1
    else retained += 1
  }
  return { existed: true, dir: abs, scanned: states.length, reclaimed, retained }
}
