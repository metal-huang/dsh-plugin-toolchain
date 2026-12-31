// @ts-check
// 子进程启动、进程树终止、在途实例跟踪与端口预留（零直接 fs.rm）。
import { spawn } from 'node:child_process'
import net from 'node:net'
import { isFetchBadPort } from 'dsh-llm-mock'
import { safeRemoveHome, shouldRemoveHome } from './safe-fs.mjs'
import { registerUserHome } from './registry.mjs'

const FREE_PORT_MAX_ATTEMPTS = 5

/** 当前已 spawn、尚未 stop 的子进程 → 其 home 与所有权（用于信号/在途兜底回收）。 */
export const activeChildren = new Map()

export function getActiveChildHomes() {
  return [...activeChildren.values()].map((m) => m.home)
}

/** 预留一个 loopback 端口再释放；Fetch bad port 直接丢弃，最多尝试 5 次。 */
export async function freePort() {
  let lastBadPort
  for (let attempt = 1; attempt <= FREE_PORT_MAX_ATTEMPTS; attempt += 1) {
    const srv = net.createServer()
    await new Promise((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => resolve(undefined))
    })
    const addr = srv.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    await new Promise((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve(undefined))))
    if (!isFetchBadPort(port)) return port
    lastBadPort = port
  }
  throw new Error(
    `freePort 连续 ${FREE_PORT_MAX_ATTEMPTS} 次取得 Fetch bad port（最后为 ${lastBadPort}）；请重试`,
  )
}

function toCmdline(cmd, args) {
  const q = (s) => (/\s/.test(s) ? `"${s}"` : s)
  return [q(cmd), ...args.map(q)].join(' ')
}

export function spawnCmd(cmd, args, opts) {
  if (process.platform === 'win32') return spawn(toCmdline(cmd, args), { ...opts, shell: true })
  return spawn(cmd, args, opts)
}

/** @param {string} cmd @param {string[]} args @param {any} [opts] */
export function run(cmd, args, opts = {}) {
  const { timeoutMs, ...spawnOpts } = opts || {}
  return new Promise((resolve, reject) => {
    const child = spawnCmd(cmd, args, {
      ...spawnOpts,
      ...(timeoutMs ? { detached: process.platform !== 'win32' } : {}),
    })
    let out = ''
    let settled = false
    let timer = null
    const finish = (err, val) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (err) reject(err)
      else resolve(val)
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        void killChild(child).finally(() => finish(null, { code: null, out, timedOut: true }))
      }, timeoutMs)
      timer.unref?.()
    }
    child.stdout?.on('data', (d) => (out += d))
    child.stderr?.on('data', (d) => (out += d))
    child.once('error', (err) => finish(err, null))
    child.once('exit', (code) => finish(null, { code, out, timedOut: false }))
  })
}

/** 杀掉子进程（Windows 杀进程树；POSIX 杀进程组）。正常 stop 与启动失败兜底共用。 */
export async function killChild(child) {
  if (!child || child.pid === undefined) return
  if (process.platform === 'win32') {
    await run('taskkill', ['/PID', String(child.pid), '/T', '/F'], {}).catch(() => {})
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  }
}

/** 销毁流、按所有权删 home（失败路径与 stop 共用），并返回 safeRemoveHome 风格结果。 */
export async function cleanupAfterChild(child, dshHome, ownHome, keepHome) {
  try {
    child.stdout?.destroy()
    child.stderr?.destroy()
    child.unref?.()
  } catch {}
  if (keepHome) {
    await registerUserHome(dshHome)
    return { removed: false, skipped: true, reason: 'keep-home' }
  }
  if (shouldRemoveHome({ ownHome, keepHome })) {
    return safeRemoveHome(dshHome, { reason: 'instance-child-cleanup' })
  }
  return { removed: false, skipped: true, reason: 'user-home' }
}

/**
 * 杀掉所有在途实例的子进程，并（仅对自建 home）连带清理目录。
 * 解决两件事：① startInstance 尚未返回时收到 SIGINT 的窗口泄漏；② 强杀后临时 home 残留。
 */
export async function killActiveInstances({ keepHomes = false } = {}) {
  const entries = [...activeChildren.entries()]
  activeChildren.clear()
  const results = []
  for (const [child, meta] of entries) {
    try {
      await killChild(child)
      if (keepHomes) results.push({ removed: false, skipped: true, reason: 'keep-homes' })
      else results.push(await cleanupAfterChild(child, meta.home, meta.own, meta.keepHome))
    } catch (e) {
      results.push({ removed: false, error: String((e && /** @type {Error} */ (e).message) || e) })
    }
  }
  return results
}

/** 启动原错误不能被清理/释放异常覆盖；所有后续异常汇总，并且无论如何尝试释放槽。 */
export async function throwStartFailure(error, cleanup, release) {
  const errors = [error]
  try {
    await cleanup()
  } catch (cleanupError) {
    errors.push(cleanupError)
  }
  try {
    await release()
  } catch (releaseError) {
    errors.push(releaseError)
  }
  if (errors.length === 1) throw error
  throw new AggregateError(
    errors,
    String((error && /** @type {Error} */ (error).message) || error),
    { cause: error },
  )
}
