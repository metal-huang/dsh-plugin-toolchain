// @ts-check
// 临时 home 残留清扫（sweep）与跳过原因判定（零直接 fs.rm，删除一律走 safeRemoveHome）。
import { readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isDryRunEnabled,
  isSameOrAncestor,
  normHome,
  OWN_PREFIXES,
  readHomeOwnerMarker,
  safeRemoveHome,
} from './safe-fs.mjs'
import { liveSlotHomes, pidAlive, validOwnerPid } from './slots.mjs'
import { canonicalHomeKey, collectSweepUserHomes } from './registry.mjs'
import { getActiveChildHomes } from './process.mjs'

/** 候选等于或包含受保护 home 时都不能删，否则父候选会连真实子 home 一起删掉。 */
function containsHome(homes, key) {
  for (const home of homes) {
    if (isSameOrAncestor(key, normHome(home))) return true
  }
  return false
}

/**
 * 判定一个临时目录该不该跳过；返回原因字符串，或 null 表示可删。
 * @returns {Promise<'user-home'|'in-use'|'too-new'|'git-repository'|'missing-owner-marker'|'invalid-owner-marker'|'error'|null>}
 */
async function skipReason(
  dir,
  { userHomes, activeHomes, olderThanMs, allowLegacyUnowned = false },
) {
  const key = await canonicalHomeKey(dir, { protectOnly: true }).catch(() => normHome(dir))
  if (containsHome(userHomes, key)) return 'user-home'
  if (containsHome(activeHomes, key)) return 'in-use'
  let entries
  try {
    const st = await stat(dir)
    if (olderThanMs > 0 && Date.now() - st.mtimeMs < olderThanMs) return 'too-new'
    entries = await readdir(dir)
  } catch {
    return 'error'
  }
  if (entries.includes('.git')) return 'git-repository'
  const { state: markerState, marker } = await readHomeOwnerMarker(dir)
  if (markerState === 'invalid') return 'invalid-owner-marker'
  if (markerState === 'missing' && !allowLegacyUnowned) return 'missing-owner-marker'
  if (markerState === 'valid' && validOwnerPid(marker) && pidAlive(marker.pid)) return 'in-use'
  return null
}

async function dirSize(dir) {
  let total = 0
  try {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) total += await dirSize(p)
      else {
        try {
          total += (await stat(p)).size
        } catch {}
      }
    }
  } catch {}
  return total
}

async function removeSweepTarget(dir, allowLegacyUnowned) {
  const r = await safeRemoveHome(dir, { reason: 'sweep', allowLegacyUnowned })
  return r.removed
}

/** 处理一个候选并直接累加结果，保持 dryRun/removed/freedBytes 的真实语义。 */
async function processSweepCandidate(
  dir,
  name,
  result,
  { userHomes, activeHomes, olderThanMs, allowLegacyUnowned },
) {
  const reason = await skipReason(dir, {
    userHomes,
    activeHomes,
    olderThanMs,
    allowLegacyUnowned,
  })
  if (reason) {
    result.skipped.push(name)
    result.skippedReasons[name] = reason
    return
  }
  if (result.dryRun) {
    const planned = await safeRemoveHome(dir, {
      reason: 'sweep',
      dryRun: true,
      allowLegacyUnowned,
    })
    if (!planned.skipped) result.wouldRemove.push(name)
    return
  }
  const size = await dirSize(dir)
  if (!(await removeSweepTarget(dir, allowLegacyUnowned))) {
    result.skipped.push(name)
    result.skippedReasons[name] = 'rm-failed'
    return
  }
  result.removed.push(name)
  result.freedBytes += size
}

/**
 * 清理残留临时 home：按前缀 + 年龄，跳过正在使用的。
 * 调用方显式指定的 home（如 DSH_E2E_HOME）属用户资产，一律跳过（原因记为 'user-home'），绝不删。
 */
export async function sweep({
  prefixes = OWN_PREFIXES,
  olderThanMs = 0,
  dryRun = false,
  allowLegacyUnowned = false,
  protectedHomes = [],
} = {}) {
  const result = {
    /** @type {string[]} */
    removed: [],
    /** @type {string[]} */
    wouldRemove: [],
    /** @type {string[]} */
    skipped: [],
    /** @type {Record<string, string>} */
    skippedReasons: {},
    freedBytes: 0,
    dryRun: Boolean(dryRun) || isDryRunEnabled(),
  }
  const activeHomes = new Set()
  for (const h of [...getActiveChildHomes(), ...(await liveSlotHomes())]) {
    activeHomes.add(await canonicalHomeKey(h, { protectOnly: true }).catch(() => normHome(h)))
  }
  const userHomes = await collectSweepUserHomes()
  for (const home of protectedHomes) {
    userHomes.add(await canonicalHomeKey(home, { protectOnly: true }))
  }
  const base = tmpdir()
  let names
  try {
    names = await readdir(base)
  } catch {
    return result
  }
  for (const name of names) {
    if (!prefixes.some((p) => name.startsWith(p))) continue
    await processSweepCandidate(join(base, name), name, result, {
      userHomes,
      activeHomes,
      olderThanMs,
      allowLegacyUnowned,
    })
  }
  return result
}
