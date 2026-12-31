import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertNativePlatform, checkNative, renderPreflightScript } from '../src/index.mjs'
import { makeTempRepo } from './_fixtures.mjs'

const BIN_PATH = resolve(fileURLToPath(new URL('../bin/dsh-plugin-gate-kit.mjs', import.meta.url)))

test('空目录（无 node_modules）无问题', (t) => {
  const d = makeTempRepo(t, 'gk-')
  assert.deepEqual(checkNative(d), [])
  assert.doesNotThrow(() => assertNativePlatform(d))
})

test('检出"非当前平台"的原生包（含 scoped 包）并使 assertNativePlatform 抛错', (t) => {
  const d = makeTempRepo(t, 'gk-')
  mkdirSync(join(d, 'node_modules', 'jscpd'), { recursive: true })
  mkdirSync(join(d, 'node_modules', 'jscpd-windows-x64-gnu'), { recursive: true })
  mkdirSync(join(d, 'node_modules', 'jscpd-linux-x64-gnu'), { recursive: true })
  mkdirSync(join(d, 'node_modules', '@scope', 'tool-darwin-arm64'), { recursive: true })

  const problems = checkNative(d)
  assert.ok(problems.some((p) => p.type === 'wrong-os'))
  assert.throws(() => assertNativePlatform(d), /平台原生包不匹配/)
})

test('jscpd 存在但缺当前平台原生包时检出 missing-current', (t) => {
  const d = makeTempRepo(t, 'gk-')
  mkdirSync(join(d, 'node_modules', 'jscpd'), { recursive: true })

  const problems = checkNative(d)
  assert.equal(problems.length, 1)
  assert.equal(problems[0].type, 'missing-current')
  assert.equal(problems[0].pkg, 'jscpd')
})

test('renderPreflightScript 包含核心实现且可直接生成 gate/preflight.mjs', () => {
  const script = renderPreflightScript()
  assert.match(script, /export function checkNative/)
  assert.match(script, /export function assertNativePlatform/)
})

test('CLI 子命令 preflight / init / check 保持向后兼容', (t) => {
  const d = makeTempRepo(t, 'gk-cli-')

  const helpOut = execFileSync(process.execPath, [BIN_PATH, '--help'], { encoding: 'utf8' })
  assert.match(helpOut, /preflight/)
  assert.match(helpOut, /init/)
  assert.match(helpOut, /check/)

  const preflightOut = execFileSync(process.execPath, [BIN_PATH, 'preflight', `--dir=${d}`], {
    encoding: 'utf8',
  })
  assert.match(preflightOut, /\[preflight\] ok/)

  execFileSync(process.execPath, [BIN_PATH, 'init', '--dir', d], { encoding: 'utf8' })
  const generated = join(d, 'gate', 'preflight.mjs')
  assert.ok(existsSync(generated))
  assert.match(readFileSync(generated, 'utf8'), /checkNative/)

  const checkOut = execFileSync(process.execPath, [BIN_PATH, 'check', '--dir', d], {
    encoding: 'utf8',
  })
  assert.match(checkOut, /✓ preflight: ok/)
})
