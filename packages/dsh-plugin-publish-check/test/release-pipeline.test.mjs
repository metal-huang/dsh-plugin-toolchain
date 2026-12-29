import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { syncFallbackVersions } from '../../../scripts/sync-fallback-versions.mjs'

const ROOT = join(import.meta.dirname, '../../..')
const publishScript = readFileSync(join(ROOT, 'scripts/publish-packages.mjs'), 'utf8')
const versionScript = readFileSync(join(ROOT, 'scripts/version-packages.mjs'), 'utf8')
const releaseWorkflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')
const ciWorkflow = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
const e2eCli = readFileSync(join(ROOT, 'packages/dsh-plugin-e2e/src/cli.mjs'), 'utf8')

test('Version Packages 命令在 changeset version 后同步 FALLBACK_PACKAGE_VERSIONS 与 lockfile', () => {
  assert.match(releaseWorkflow, /^\s*version: node scripts\/version-packages\.mjs$/m)

  const changesetVersion = versionScript.indexOf("run('pnpm', ['exec', 'changeset', 'version'])")
  const syncFallback = versionScript.indexOf("'sync-fallback-versions.mjs'")
  const syncLockfile = versionScript.indexOf(
    "run('pnpm', ['install', '--lockfile-only', '--ignore-scripts'])",
  )
  assert.ok(changesetVersion >= 0, '找不到 changeset version')
  assert.ok(
    syncFallback > changesetVersion,
    'FALLBACK_PACKAGE_VERSIONS 必须在 changeset version 后同步',
  )
  assert.ok(syncLockfile > syncFallback, 'lockfile 必须在 FALLBACK_PACKAGE_VERSIONS 同步后更新')
  assert.match(versionScript, /if \(result\.error\)/)
  assert.match(versionScript, /process\.exit\(1\)/)
  assert.match(versionScript, /if \(result\.status !== 0\)/)
  assert.match(versionScript, /process\.exit\(result\.status \?\? 1\)/)
})

test('syncFallbackVersions 能从临时仓库同步包版本、保留外部依赖并保持幂等', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-fallback-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'packages', 'dsh-plugin-alpha'), { recursive: true })
  mkdirSync(join(dir, 'packages', 'dsh-plugin-toolchain', 'src'), { recursive: true })
  writeFileSync(
    join(dir, 'packages', 'dsh-plugin-alpha', 'package.json'),
    JSON.stringify({ name: 'dsh-plugin-alpha', version: '0.9.1' }),
  )
  writeFileSync(
    join(dir, 'packages', 'dsh-plugin-toolchain', 'package.json'),
    JSON.stringify({ name: 'dsh-plugin-toolchain', version: '0.2.0' }),
  )
  const bootstrapPath = join(dir, 'packages', 'dsh-plugin-toolchain', 'src', 'bootstrap.mjs')
  writeFileSync(
    bootstrapPath,
    [
      'export const FALLBACK_PACKAGE_VERSIONS = Object.freeze({',
      "  'dsh-plugin-alpha': '0.1.0',",
      "  'dsh-plugin-toolchain': '0.1.1',",
      "  'playwright-core': '1.59.1',",
      '})',
      '',
    ].join('\n'),
  )
  const first = syncFallbackVersions({ rootDir: dir })
  assert.equal(first.changed, true)
  assert.equal(first.count, 3)
  const updated = readFileSync(bootstrapPath, 'utf8')
  assert.match(updated, /'dsh-plugin-alpha': '0\.9\.1',/)
  assert.match(updated, /'dsh-plugin-toolchain': '0\.2\.0',/)
  assert.match(updated, /'playwright-core': '1\.59\.1',/)

  const second = syncFallbackVersions({ rootDir: dir })
  assert.equal(second.changed, false, '第二次执行必须幂等')
})

test('Version Packages 机器人提交不被 husky 的生成物格式检查误拦', () => {
  assert.match(releaseWorkflow, /^\s+HUSKY: 0$/m)
})

test('CI 使用绝对路径调用 DSH CLI', () => {
  assert.match(
    ciWorkflow,
    /DSH_CLI: (?:\/tmp\/dsh-cli|\$\{\{ github\.workspace \}\})\/node_modules\/\.bin\/dsh/,
  )
  assert.doesNotMatch(ciWorkflow, /DSH_CLI: node_modules\/\.bin\/dsh/)
})

test('CI 使用预装 Chrome，不下载 Playwright 浏览器', () => {
  assert.match(ciWorkflow, /DSH_E2E_CHANNEL: chrome/)
  assert.match(ciWorkflow, /- run: google-chrome --version/)
  assert.doesNotMatch(ciWorkflow, /dsh-plugin-e2e install-browser/)
  assert.doesNotMatch(ciWorkflow, /DSH_E2E_CHANNEL: chromium/)
})

test('CLI 帮助列出已用于 CI 的 Chrome 通道', () => {
  assert.ok(e2eCli.includes('[--channel chromium|chrome|msedge]'))
})

test('dry-run 不查询已发布版本，并逐包传入 npm publish --dry-run', () => {
  const loopStart = publishScript.indexOf('// ---- 逐包按序发布 ----')
  const loopEnd = publishScript.indexOf('if (failed) process.exit(1)', loopStart)
  assert.ok(loopStart >= 0 && loopEnd > loopStart, '找不到逐包发布控制流')
  const publishLoop = publishScript.slice(loopStart, loopEnd)

  assert.match(publishLoop, /if \(!FORCE && !DRY\) \{/)
  assert.match(publishLoop, /npm\(\['view',/)
  assert.match(publishLoop, /if \(DRY\) \{[\s\S]*?args\.push\('--dry-run', '--force'\)/)
  assert.match(publishLoop, /spawnSync\('npm', args,/)
})

test('CI 与本地 tag/tag push 失败都非零退出并提示半发布状态', () => {
  assert.match(publishScript, /if \(!DRY && !NO_TAG\) \{/)
  const helperStart = publishScript.indexOf('function failTag(')
  const helperEnd = publishScript.indexOf('if (!DRY && !NO_TAG)', helperStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart, '找不到 tag 失败处理函数')
  const failTagHelper = publishScript.slice(helperStart, helperEnd)
  assert.match(failTagHelper, /npm 包可能已发布，但 tag 未完成/)
  assert.match(failTagHelper, /process\.exit\(1\)/)
  const failurePaths = publishScript.match(/failTag\('(?:changeset tag 失败|tag 推送失败)'/g)
  assert.equal(failurePaths?.length, 3, 'CI tag、CI push、本地 tag 三条失败路径都必须拦截')
})
