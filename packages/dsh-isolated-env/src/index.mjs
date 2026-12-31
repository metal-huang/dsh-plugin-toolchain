// @ts-check
// dsh-isolated-env 公共入口：按安全边界拆分为 safe-fs / slots / registry / process / sweep / instance。
// 唯一拥有直接 fs.rm / unlink / rmdir 权限的模块是 ./safe-fs.mjs。
export {
  OWN_PREFIXES,
  TMP_HOME_PACKAGE,
  assertDeletableHome,
  assertSafeHome,
  createTempHome,
  isDryRunEnabled,
  removeTempLink,
  safeRemoveHome,
  shouldRemoveHome,
} from './safe-fs.mjs'
export { acquireSlot, defaultSlots, resetSlots } from './slots.mjs'
export { registerUserHome } from './registry.mjs'
export { freePort, killActiveInstances, killChild } from './process.mjs'
export { sweep } from './sweep.mjs'
export { DEFAULT_DSH_CLI, mockPatch, seedWorkspace, startInstance } from './instance.mjs'
