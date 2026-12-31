import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { isolateProcessTemp } from '../../../gate/test-fixtures.mjs'

after(isolateProcessTemp('iso-invariants-faults-'))

const {
  HOME_OWNER_MARKER,
  OWN_PREFIXES,
  SLOT_DIR,
  assertDeletableHome,
  assertSafeHome,
  createTempHome,
  isDryRunEnabled,
  isSameOrAncestor,
  isValidHomeOwnerMarker,
  normHome,
  readHomeOwnerMarker,
  removeMovedAsideSlotDir,
  removeSlotTempFile,
  removeTempLink,
  safeRemoveHome,
  shouldRemoveHome,
} = await import('../src/safe-fs.mjs')

const VALID_UUID = '123e4567-e89b-42d3-a456-426614174000'

function makeErr(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function withEnv(t, overrides) {
  const prev = {}
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
}

function captureConsole(t, method) {
  const orig = console[method]
  const lines = []
  console[method] = (...args) => lines.push(args.join(' '))
  t.after(() => {
    console[method] = orig
  })
  return lines
}

function mkTmpFixture(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('normHome / isSameOrAncestor / shouldRemoveHome / isDryRunEnabled 基础不变量', (t) => {
  const root = parse(tmpdir()).root
  assert.equal(normHome(root), process.platform === 'win32' ? root.toLowerCase() : root)
  const sample = join(tmpdir(), 'norm-probe')
  assert.equal(normHome(sample + '/'), normHome(sample))
  assert.equal(normHome(join(sample, 'sub', '..')), normHome(sample))

  assert.equal(isSameOrAncestor('', sample), false)
  assert.equal(isSameOrAncestor(sample, ''), false)
  assert.equal(isSameOrAncestor(normHome(sample), normHome(sample)), true)
  assert.equal(isSameOrAncestor(normHome(root), normHome(sample)), true)
  assert.equal(isSameOrAncestor(normHome(sample), normHome(join(sample, 'child'))), true)
  assert.equal(isSameOrAncestor(normHome(sample), normHome(sample + '-sibling')), false)

  assert.equal(shouldRemoveHome(), false)
  assert.equal(shouldRemoveHome({ ownHome: false, keepHome: false }), false)
  assert.equal(shouldRemoveHome({ ownHome: true, keepHome: true }), false)
  assert.equal(shouldRemoveHome({ ownHome: true, keepHome: false }), true)

  withEnv(t, { DSH_E2E_DRY_RUN: undefined })
  assert.equal(isDryRunEnabled(), false)
  process.env.DSH_E2E_DRY_RUN = '0'
  assert.equal(isDryRunEnabled(), false)
  process.env.DSH_E2E_DRY_RUN = '1'
  assert.equal(isDryRunEnabled(), true)
})

test('assertSafeHome 拒绝空值、根目录、受保护目录及其祖先、路径穿越与临时根', (t) => {
  for (const blank of ['', '   ', '\t\n', null, undefined, 123, {}]) {
    assert.throws(() => assertSafeHome(blank), /不能为空/, `应拒绝空/非法输入: ${String(blank)}`)
  }

  const root = parse(os.homedir()).root
  for (const rootLike of [root, join(root, 'sub', '..')]) {
    assert.throws(() => assertSafeHome(rootLike), /根目录/, `应拒绝根路径: ${rootLike}`)
  }

  const customTmpEnv = mkTmpFixture(t, 'fake-tmp-env-')
  withEnv(t, { TEMP: customTmpEnv })
  for (const tmpRoot of [tmpdir(), customTmpEnv, join(tmpdir(), 'sub', '..')]) {
    assert.throws(() => assertSafeHome(tmpRoot), /系统临时根目录/, `应拒绝临时根: ${tmpRoot}`)
  }

  const customAppData = mkTmpFixture(t, 'fake-appdata-')
  const customLocal = mkTmpFixture(t, 'fake-localappdata-')
  withEnv(t, {
    APPDATA: customAppData,
    LOCALAPPDATA: customLocal,
  })

  const protectedTargets = [
    os.homedir(),
    dirname(os.homedir()),
    process.cwd(),
    dirname(process.cwd()),
    join(process.cwd(), 'sub', '..'),
    join(process.cwd(), '..'),
    customAppData,
    customLocal,
  ]
  for (const p of protectedTargets) {
    assert.throws(() => assertSafeHome(p), /高危路径|根目录/, `应拒绝受保护路径: ${p}`)
  }

  const safe = join(tmpdir(), 'dsh-safe-probe', 'sub', '..', 'ok')
  assert.equal(assertSafeHome(safe), resolve(join(tmpdir(), 'dsh-safe-probe', 'ok')))
})

test('assertDeletableHome 拒绝空值、根、受保护目录、穿越、嵌套与非本库前缀，放行双前缀', () => {
  for (const blank of ['', '   ', '\r\n', null, undefined, 0]) {
    assert.throws(() => assertDeletableHome(blank), /路径为空/)
  }

  const root = parse(os.homedir()).root
  assert.throws(() => assertDeletableHome(root), /根目录/)

  for (const p of [os.homedir(), dirname(os.homedir()), process.cwd(), dirname(process.cwd())]) {
    assert.throws(() => assertDeletableHome(p), /受保护目录|根目录/)
  }

  const wrongParent = [
    tmpdir(),
    join(tmpdir(), 'dsh-isolated-env-a', 'nested'),
    join(tmpdir(), 'dsh-isolated-env-a', '..', '..', 'dsh-isolated-env-escape'),
    join(dirname(tmpdir()), 'dsh-isolated-env-outside'),
  ]
  for (const p of wrongParent) {
    assert.throws(() => assertDeletableHome(p), /不在系统临时根目录下|受保护目录|根目录/)
  }

  const wrongPrefix = [
    join(tmpdir(), 'dsh-isolated-env'),
    join(tmpdir(), 'dsh-e2e-stdio'),
    join(tmpdir(), 'dsh-acl-123'),
    join(tmpdir(), 'dsh-isolated-env-a', '..', 'other-dir'),
  ]
  for (const p of wrongPrefix) {
    assert.throws(() => assertDeletableHome(p), /不带本库前缀/)
  }

  for (const prefix of OWN_PREFIXES) {
    const ok = join(tmpdir(), `${prefix}valid-target`)
    assert.equal(assertDeletableHome(ok), resolve(ok))
  }
})

test('isValidHomeOwnerMarker 与 readHomeOwnerMarker 覆盖合法/旧格式/损坏/非ENOENT读取错误', async (t) => {
  const validBase = {
    formatVersion: 1,
    uuid: VALID_UUID,
    pid: process.pid,
    createdAt: new Date().toISOString(),
    packageName: 'dsh-isolated-env',
    packageVersion: '1.0.0',
  }
  assert.equal(isValidHomeOwnerMarker(validBase), true)

  const legacyNoPid = { ...validBase }
  delete legacyNoPid.pid
  assert.equal(isValidHomeOwnerMarker(legacyNoPid), true)

  const invalidCases = [
    null,
    undefined,
    'string',
    { ...validBase, formatVersion: 2 },
    { ...validBase, formatVersion: '1' },
    { ...validBase, packageName: 'other-pkg' },
    { ...validBase, packageVersion: '' },
    { ...validBase, packageVersion: 123 },
    { ...validBase, uuid: 'not-a-uuid' },
    { ...validBase, uuid: '123e4567-e89b-02d3-a456-426614174000' },
    { ...validBase, uuid: '123e4567-e89b-42d3-0456-426614174000' },
    { ...validBase, createdAt: 'not-a-date' },
    { ...validBase, createdAt: 12345 },
    { ...validBase, pid: 0 },
    { ...validBase, pid: -5 },
    { ...validBase, pid: 1.5 },
    { ...validBase, pid: '123' },
    { ...validBase, pid: null },
  ]
  for (const candidate of invalidCases) {
    assert.equal(isValidHomeOwnerMarker(candidate), false)
  }

  const missingDir = mkTmpFixture(t, 'dsh-isolated-env-m-missing-')
  assert.deepEqual(await readHomeOwnerMarker(missingDir), { state: 'missing', marker: null })

  const badJsonDir = mkTmpFixture(t, 'dsh-isolated-env-m-json-')
  writeFileSync(join(badJsonDir, HOME_OWNER_MARKER), '{not json')
  assert.deepEqual(await readHomeOwnerMarker(badJsonDir), { state: 'invalid', marker: null })

  const badSchemaDir = mkTmpFixture(t, 'dsh-isolated-env-m-schema-')
  writeFileSync(join(badSchemaDir, HOME_OWNER_MARKER), JSON.stringify({ ...validBase, pid: -1 }))
  assert.deepEqual(await readHomeOwnerMarker(badSchemaDir), { state: 'invalid', marker: null })

  // marker 路径是目录时 readFile 触发 EISDIR（非 ENOENT）-> 必须判 invalid
  const dirMarker = mkTmpFixture(t, 'dsh-isolated-env-m-eisdir-')
  mkdirSync(join(dirMarker, HOME_OWNER_MARKER))
  assert.deepEqual(await readHomeOwnerMarker(dirMarker), { state: 'invalid', marker: null })
})

test('removeTempLink 拒绝根/越界/父目录符号链接逃逸/文件/非空目录，放行悬空软链与空目录', async (t) => {
  for (const empty of ['', null, undefined]) {
    await assert.doesNotReject(() => removeTempLink(empty))
  }

  const allowedRoot = mkTmpFixture(t, 'dsh-isolated-env-linkroot-')
  const outsideDir = mkTmpFixture(t, 'dsh-isolated-env-outside-')
  const siblingDir = mkTmpFixture(t, 'dsh-isolated-env-linkroot-sib-')

  await assert.rejects(() => removeTempLink(allowedRoot, allowedRoot), /根目录本身/)
  await assert.rejects(
    () => removeTempLink(join(allowedRoot, '..', 'escape'), allowedRoot),
    /不在允许/,
  )
  await assert.rejects(() => removeTempLink(join(siblingDir, 'x'), allowedRoot), /不在允许/)

  // 不存在的路径静默返回（ENOENT）
  await assert.doesNotReject(() => removeTempLink(join(allowedRoot, 'does-not-exist'), allowedRoot))

  // POSIX 下父路径是普通文件 -> lstat 抛 ENOTDIR（非 ENOENT）必须上抛；Windows 返回 ENOENT 视为已消失
  const regularFile = join(allowedRoot, 'plain.txt')
  writeFileSync(regularFile, 'keep')
  if (process.platform !== 'win32') {
    await assert.rejects(() => removeTempLink(join(regularFile, 'child'), allowedRoot), {
      code: 'ENOTDIR',
    })
  }

  // 符号链接逃逸 allowedRoot：allowedRoot/escape-parent -> outsideDir
  const victimLink = join(outsideDir, 'victim-link')
  const victimTarget = join(outsideDir, 'victim-target.txt')
  writeFileSync(victimTarget, 'sacred')
  symlinkSync(victimTarget, victimLink)
  const escapeParent = join(allowedRoot, 'escape-parent')
  symlinkSync(outsideDir, escapeParent, process.platform === 'win32' ? 'junction' : 'dir')

  await assert.rejects(
    () => removeTempLink(join(escapeParent, 'victim-link'), allowedRoot),
    /真实父目录越过允许的根/,
  )
  assert.equal(existsSync(victimLink), true, '越界父链接内的目标绝不能被删')
  assert.equal(readFileSync(victimTarget, 'utf8'), 'sacred')

  // 合法的直接子 symlink（即使指向外部）只 unlink 链接自身，不动外部目标
  await removeTempLink(escapeParent, allowedRoot)
  assert.equal(existsSync(escapeParent), false)
  assert.equal(existsSync(victimTarget), true)

  // 悬空 symlink（指向不存在的目标）应被安全 unlink
  const dangling = join(allowedRoot, 'dangling-link')
  symlinkSync(join(outsideDir, 'no-such-target'), dangling)
  await removeTempLink(dangling, allowedRoot)
  assert.equal(existsSync(dangling), false)

  // 普通文件与非空真实目录必须拒绝
  await assert.rejects(() => removeTempLink(regularFile, allowedRoot), /不是 symlink/)
  assert.equal(readFileSync(regularFile, 'utf8'), 'keep')

  const nonEmpty = join(allowedRoot, 'non-empty-dir')
  mkdirSync(nonEmpty)
  writeFileSync(join(nonEmpty, 'file.txt'), 'keep')
  await assert.rejects(() => removeTempLink(nonEmpty, allowedRoot), /非空真实目录/)
  assert.equal(readFileSync(join(nonEmpty, 'file.txt'), 'utf8'), 'keep')

  // 空占位目录允许 rmdir
  const emptyDir = join(allowedRoot, 'empty-dir')
  mkdirSync(emptyDir)
  await removeTempLink(emptyDir, allowedRoot)
  assert.equal(existsSync(emptyDir), false)
})

test('safeRemoveHome 守卫：拒绝 .git / 坏 marker / 缺 marker / 非目录；支持环境变量 dryRun 与预览截断', async (t) => {
  const logs = captureConsole(t, 'log')

  // 1. 含 .git 的目录（即使有合法 marker 或 allowLegacyUnowned:true）也必须拒绝
  const gitOwned = await createTempHome('gitowned')
  t.after(() => {
    if (existsSync(gitOwned)) rmSync(gitOwned, { recursive: true, force: true })
  })
  mkdirSync(join(gitOwned, '.git'))
  await assert.rejects(() => safeRemoveHome(gitOwned), /含 \.git/)
  await assert.rejects(() => safeRemoveHome(gitOwned, { allowLegacyUnowned: true }), /含 \.git/)
  assert.equal(existsSync(join(gitOwned, '.git')), true)

  // 2. 缺 marker 默认拒绝，allowLegacyUnowned:true 放行
  const unowned = mkTmpFixture(t, 'dsh-isolated-env-unowned-')
  await assert.rejects(() => safeRemoveHome(unowned), /缺少/)

  // 3. 环境变量 DSH_E2E_DRY_RUN=1：空目录预览“空”，多于 8 项预览截断“…”
  withEnv(t, { DSH_E2E_DRY_RUN: '1' })
  const dryEmpty = await safeRemoveHome(unowned, { allowLegacyUnowned: true })
  assert.equal(dryEmpty.dryRun, true)
  assert.equal(dryEmpty.removed, false)
  assert.equal(existsSync(unowned), true)
  assert.ok(logs.some((l) => l.includes('0 项：空')))

  const manyDir = await createTempHome('manyitems')
  t.after(() => {
    if (existsSync(manyDir)) rmSync(manyDir, { recursive: true, force: true })
  })
  for (let i = 0; i < 10; i += 1) writeFileSync(join(manyDir, `f-${i}.txt`), String(i))
  const dryMany = await safeRemoveHome(manyDir)
  assert.equal(dryMany.dryRun, true)
  assert.ok(logs.some((l) => l.includes(', …')))

  // 4. 损坏 marker（含 EISDIR 目录型 marker）即便 allowLegacyUnowned:true 仍拒绝
  const corruptDir = mkTmpFixture(t, 'dsh-isolated-env-corrupt-dir-')
  mkdirSync(join(corruptDir, HOME_OWNER_MARKER))
  await assert.rejects(() => safeRemoveHome(corruptDir), /损坏/)
  await assert.rejects(() => safeRemoveHome(corruptDir, { allowLegacyUnowned: true }), /损坏/)

  // 5. 同前缀普通文件：lstat 判定非真实目录并拒绝，原文件保留
  const plainFile = join(tmpdir(), `dsh-isolated-env-notdir-${process.pid}-${Date.now()}`)
  writeFileSync(plainFile, 'file')
  t.after(() => {
    if (existsSync(plainFile)) rmSync(plainFile, { force: true })
  })
  await assert.rejects(() => safeRemoveHome(plainFile), /不是真实目录/)
  assert.equal(readFileSync(plainFile, 'utf8'), 'file')
})

test('safeRemoveHome 回归：拒绝符号链接隔离 home（禁止跟随删除外部目标）', async (t) => {
  const victimDir = await createTempHome('symvictim')
  const victimFile = join(victimDir, 'keep.txt')
  writeFileSync(victimFile, 'sacred')
  t.after(() => {
    if (existsSync(victimDir)) rmSync(victimDir, { recursive: true, force: true })
  })

  const symlinkHome = join(tmpdir(), `dsh-isolated-env-symlink-${process.pid}-${Date.now()}`)
  symlinkSync(victimDir, symlinkHome, process.platform === 'win32' ? 'junction' : 'dir')
  t.after(() => {
    rmSync(symlinkHome, { force: true })
  })

  // 即使目标含合法 owner marker 或传入 allowLegacyUnowned:true，也绝不能跟随符号链接删外部目录内容
  await assert.rejects(() => safeRemoveHome(symlinkHome), /符号链接/)
  await assert.rejects(() => safeRemoveHome(symlinkHome, { allowLegacyUnowned: true }), /符号链接/)
  assert.equal(readFileSync(victimFile, 'utf8'), 'sacred')

  // 悬空符号链接同样拒绝
  const danglingHome = join(tmpdir(), `dsh-isolated-env-dangling-${process.pid}-${Date.now()}`)
  symlinkSync(join(tmpdir(), 'nonexistent-victim-target'), danglingHome)
  t.after(() => {
    rmSync(danglingHome, { force: true })
  })
  await assert.rejects(() => safeRemoveHome(danglingHome), /符号链接/)
})

test('safeRemoveHome 故障注入：子项 EBUSY 重试后成功；持续 EBUSY 重试 3 次后大声失败并保留 marker', async (t) => {
  const errLogs = captureConsole(t, 'error')

  // 场景 A：子项前 2 次 EBUSY，第 3 次成功 -> 整个目录成功清理
  const retryOkHome = await createTempHome('retryok')
  t.after(() => {
    if (existsSync(retryOkHome)) rmSync(retryOkHome, { recursive: true, force: true })
  })
  const flakyChild = join(retryOkHome, 'flaky.lock')
  writeFileSync(flakyChild, 'busy')

  let flakyAttempts = 0
  const okRes = await safeRemoveHome(retryOkHome, {
    _rmFn: async (target, opts) => {
      if (target === flakyChild) {
        flakyAttempts += 1
        if (flakyAttempts < 3) throw makeErr('EBUSY', `EBUSY attempt ${flakyAttempts}`)
      }
      return rm(target, opts)
    },
    _delayMs: 0,
  })
  assert.equal(okRes.removed, true)
  assert.equal(flakyAttempts, 3)
  assert.equal(existsSync(retryOkHome), false)

  // 场景 B：2 个子项持续 EBUSY，重试 3 次后失败，干净子项已删，marker 从未被删且内容完整
  const persistHome = await createTempHome('persistbusy')
  t.after(() => {
    if (existsSync(persistHome)) rmSync(persistHome, { recursive: true, force: true })
  })
  const lockedA = join(persistHome, 'a-locked.lock')
  const lockedB = join(persistHome, 'b-locked.lock')
  const cleanC = join(persistHome, 'c-clean.txt')
  const markerPath = join(persistHome, HOME_OWNER_MARKER)
  const origMarker = readFileSync(markerPath, 'utf8')
  writeFileSync(lockedA, 'busy-a')
  writeFileSync(lockedB, 'busy-b')
  writeFileSync(cleanC, 'clean')

  let attemptsA = 0
  const rmTargets = []
  const failRes = await safeRemoveHome(persistHome, {
    _rmFn: async (target, opts) => {
      rmTargets.push(target)
      if (target === lockedA) {
        attemptsA += 1
        throw makeErr('EBUSY', 'EBUSY on lockedA')
      }
      if (target === lockedB) {
        throw makeErr('EBUSY', 'EBUSY on lockedB')
      }
      return rm(target, opts)
    },
    _delayMs: 0,
  })
  assert.equal(failRes.removed, false)
  assert.match(failRes.error, /EBUSY on lockedA/)
  assert.equal(attemptsA, 3, '应精确重试 3 次')
  assert.equal(rmTargets.includes(markerPath), false, '子项未清时不得删除 marker')
  assert.equal(rmTargets.includes(persistHome), false, '子项未清时不得删除根目录')
  assert.equal(existsSync(cleanC), false, '兄弟干净子项应已删除')
  assert.equal(readFileSync(markerPath, 'utf8'), origMarker)
  assert.ok(errLogs.some((l) => l.includes('[cleanup][FAILED]') && l.includes('已重试 3 次')))
})

test('safeRemoveHome 故障注入：根目录删除失败时恢复 marker / 已消失(ENOENT) / stat或write失败合并报错', async (t) => {
  const errLogs = captureConsole(t, 'error')

  // 1. 根目录持续 EBUSY，目录仍在 -> 每次重试恢复 marker，readFileFn 因缓存仅读 1 次
  const busyRoot = await createTempHome('rootbusy')
  t.after(() => {
    if (existsSync(busyRoot)) rmSync(busyRoot, { recursive: true, force: true })
  })
  const busyMarkerPath = join(busyRoot, HOME_OWNER_MARKER)
  const busyOrig = readFileSync(busyMarkerPath, 'utf8')
  let readCount = 0
  let rootCalls = 0
  const r1 = await safeRemoveHome(busyRoot, {
    _readFileFn: async (p, enc) => {
      readCount += 1
      return readFileSync(p, enc)
    },
    _rmFn: async (target, opts) => {
      if (target === busyRoot) {
        rootCalls += 1
        throw makeErr('EBUSY', 'EBUSY root busy')
      }
      return rm(target, opts)
    },
    _delayMs: 0,
  })
  assert.equal(r1.removed, false)
  assert.equal(rootCalls, 3)
  assert.equal(readCount, 1, 'savedMarkerRef 应在首次读取后跨重试复用')
  assert.equal(readFileSync(busyMarkerPath, 'utf8'), busyOrig)

  // 2A. 根目录删除其实已移除目录但仍抛非 Error 字符串 -> stat 得 ENOENT 跳过恢复，第 2 次 readdir ENOENT 判成功
  const vanishedOk = await createTempHome('vanishedok')
  t.after(() => {
    if (existsSync(vanishedOk)) rmSync(vanishedOk, { recursive: true, force: true })
  })
  let writeCalledA = 0
  const r2a = await safeRemoveHome(vanishedOk, {
    _rmFn: async (target, opts) => {
      await rm(target, opts)
      if (target === vanishedOk) throw 'spurious-root-error-after-delete'
    },
    _writeFileFn: async (...args) => {
      writeCalledA += 1
      return writeFile(...args)
    },
    _delayMs: 0,
  })
  assert.equal(r2a.removed, true)
  assert.equal(writeCalledA, 0, '目录已 ENOENT 消失时绝不应重建 marker')
  assert.equal(existsSync(vanishedOk), false)

  // 2B. 根目录 rm 失败且 _statFn 报 ENOENT -> 不调用 writeFileFn，仅报原 rootErr（无合并恢复错误）
  const vanishedStat = await createTempHome('vanishedstat')
  t.after(() => {
    if (existsSync(vanishedStat)) rmSync(vanishedStat, { recursive: true, force: true })
  })
  let writeCalledB = 0
  const r2b = await safeRemoveHome(vanishedStat, {
    _rmFn: async (target, opts) => {
      if (target === vanishedStat) throw makeErr('EBUSY', 'EBUSY root')
      return rm(target, opts)
    },
    _statFn: async () => {
      throw makeErr('ENOENT', 'ENOENT already gone')
    },
    _writeFileFn: async (...args) => {
      writeCalledB += 1
      return writeFile(...args)
    },
    _delayMs: 0,
  })
  assert.equal(r2b.removed, false)
  assert.equal(writeCalledB, 0)
  assert.equal(r2b.error, 'EBUSY root')

  // 3. _statFn 抛非 ENOENT -> 合并报告 rootErr 与 statErr
  const statFailHome = await createTempHome('statfail')
  t.after(() => {
    if (existsSync(statFailHome)) rmSync(statFailHome, { recursive: true, force: true })
  })
  const r3 = await safeRemoveHome(statFailHome, {
    _rmFn: async (target, opts) => {
      if (target === statFailHome) throw makeErr('EBUSY', 'EBUSY root')
      return rm(target, opts)
    },
    _statFn: async () => {
      throw makeErr('EACCES', 'EACCES stat denied')
    },
    _delayMs: 0,
  })
  assert.equal(r3.removed, false)
  assert.match(r3.error, /EBUSY root.*恢复 \.dsh-isolated-env-owner\.json 失败.*EACCES stat denied/)
  assert.ok(errLogs.some((l) => l.includes('核对目录状态以恢复')))

  // 4. _writeFileFn 写回 marker 失败 -> 合并报告 rootErr 与 writeErr
  const writeFailHome = await createTempHome('writefail')
  t.after(() => {
    if (existsSync(writeFailHome)) rmSync(writeFailHome, { recursive: true, force: true })
  })
  const r4 = await safeRemoveHome(writeFailHome, {
    _rmFn: async (target, opts) => {
      if (target === writeFailHome) throw makeErr('EBUSY', 'EBUSY root')
      return rm(target, opts)
    },
    _writeFileFn: async () => {
      throw makeErr('EPERM', 'EPERM write denied')
    },
    _delayMs: 0,
  })
  assert.equal(r4.removed, false)
  assert.match(r4.error, /EBUSY root.*恢复 \.dsh-isolated-env-owner\.json 失败.*EPERM write denied/)
  assert.ok(errLogs.some((l) => l.includes('恢复 .dsh-isolated-env-owner.json 失败')))

  // 5. legacy 无 marker 目录根目录 rm 失败 -> savedMarkerRaw===null，不调 statFn/writeFileFn
  const legacyRootFail = mkTmpFixture(t, 'dsh-isolated-env-legacy-rfail-')
  let legacyStatCalls = 0
  let legacyWriteCalls = 0
  const r5 = await safeRemoveHome(legacyRootFail, {
    allowLegacyUnowned: true,
    _rmFn: async (target, opts) => {
      if (target === legacyRootFail) throw makeErr('EBUSY', 'EBUSY legacy root')
      return rm(target, opts)
    },
    _statFn: async () => {
      legacyStatCalls += 1
    },
    _writeFileFn: async () => {
      legacyWriteCalls += 1
    },
    _delayMs: 0,
  })
  assert.equal(r5.removed, false)
  assert.equal(r5.error, 'EBUSY legacy root')
  assert.equal(legacyStatCalls, 0)
  assert.equal(legacyWriteCalls, 0)

  // 6. 重试期间目录被替换为普通文件 -> removeHomeTreeOnce 内 readdir 抛 ENOTDIR（非 ENOENT）
  const mutatedHome = await createTempHome('mutated')
  t.after(() => {
    if (existsSync(mutatedHome)) rmSync(mutatedHome, { recursive: true, force: true })
  })
  let mutatedOnce = false
  const r6 = await safeRemoveHome(mutatedHome, {
    _rmFn: async (target, opts) => {
      await rm(target, opts)
      if (target === mutatedHome && !mutatedOnce) {
        mutatedOnce = true
        writeFileSync(mutatedHome, 'now-a-file')
        throw makeErr('EBUSY', 'replaced by file')
      }
    },
    _delayMs: 0,
  })
  assert.equal(r6.removed, false)
  assert.match(r6.error, /ENOTDIR/)
})

test('removeMovedAsideSlotDir / removeSlotTempFile / createTempHome 边界守卫', async (t) => {
  for (const badKind of ['', '   ', '123', 'BadCase', 'a-b', '../evil']) {
    await assert.rejects(() => createTempHome(badKind), /拒绝创建临时 home/)
  }

  mkdirSync(SLOT_DIR, { recursive: true })
  const outsideSlot = mkTmpFixture(t, 'dsh-isolated-env-outslot-')

  await assert.rejects(
    () => removeMovedAsideSlotDir(join(outsideSlot, 'slot-0.aside')),
    /不在 .* 下/,
  )
  await assert.rejects(
    () => removeMovedAsideSlotDir(join(SLOT_DIR, 'not-a-slot-dir')),
    /名称不匹配/,
  )

  const validSlotAside = join(SLOT_DIR, 'slot-99.aside-test')
  const validLockAside = join(SLOT_DIR, 'user-homes.json.lock.aside-test')
  mkdirSync(validSlotAside, { recursive: true })
  mkdirSync(validLockAside, { recursive: true })
  t.after(() => {
    if (existsSync(validSlotAside)) rmSync(validSlotAside, { recursive: true, force: true })
    if (existsSync(validLockAside)) rmSync(validLockAside, { recursive: true, force: true })
  })
  await removeMovedAsideSlotDir(validSlotAside)
  await removeMovedAsideSlotDir(validLockAside)
  assert.equal(existsSync(validSlotAside), false)
  assert.equal(existsSync(validLockAside), false)

  await assert.rejects(() => removeSlotTempFile(join(outsideSlot, 'a.tmp')), /非槽临时文件/)
  await assert.rejects(() => removeSlotTempFile(join(SLOT_DIR, 'user-homes.json')), /非槽临时文件/)

  const validTmp = join(SLOT_DIR, 'user-homes.json.test.tmp')
  writeFileSync(validTmp, 'tmp')
  t.after(() => {
    if (existsSync(validTmp)) rmSync(validTmp, { force: true })
  })
  await removeSlotTempFile(validTmp)
  assert.equal(existsSync(validTmp), false)
})
