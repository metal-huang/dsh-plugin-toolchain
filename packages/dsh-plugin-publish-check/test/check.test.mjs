import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { checkPublish, entriesMissingFromTarball, extractNpmPackReport } from '../src/index.mjs'

test('健康的插件包：无错误', () => {
  const d = mkdtempSync(join(tmpdir(), 'pc-'))
  const pj = {
    name: 'x-plugin',
    version: '0.1.0',
    private: false,
    license: 'MIT',
    description: 'x',
    repository: { type: 'git', url: 'https://github.com/a/b' },
    exports: { '.': './index.js', './client': './client.js' },
    files: ['index.js', 'client.js', 'cordis.patch.yml'],
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
  }
  writeFileSync(join(d, 'package.json'), JSON.stringify(pj))
  writeFileSync(join(d, 'index.js'), 'export function apply() {}\n')
  writeFileSync(join(d, 'client.js'), '// client\n')
  writeFileSync(join(d, 'cordis.patch.yml'), '- insert: []\n')
  const r = checkPublish(d)
  assert.deepEqual(r.errors, [])
})

test('tarball 缺入口文件会被检出（P0 发布盲区）', () => {
  const targets = [
    ['main', 'src/index.mjs'],
    ['bin:x', './bin/x.mjs'],
  ]
  assert.deepEqual(entriesMissingFromTarball(targets, ['README.md']), [
    ['main', 'src/index.mjs'],
    ['bin:x', 'bin/x.mjs'],
  ])
  assert.deepEqual(entriesMissingFromTarball(targets, ['src/index.mjs', 'bin/x.mjs']), [])
})

test('通配 exports 无匹配文件也会被检出（P0 盲区）', () => {
  const d = mkdtempSync(join(tmpdir(), 'pc-glob-'))
  const missing = entriesMissingFromTarball([['exports/./x', './dist/*.js']], [], d)
  assert.equal(missing.length, 1)
  assert.match(String(missing[0][1]), /无匹配文件/)
})

function makeBinPackage(binPath, firstLine = '#!/usr/bin/env node', stringForm = false) {
  const d = mkdtempSync(join(tmpdir(), 'pc-bin-'))
  mkdirSync(join(d, 'src'))
  writeFileSync(
    join(d, 'package.json'),
    JSON.stringify({
      name: 'x-cli',
      version: '0.1.0',
      license: 'MIT',
      description: 'x',
      repository: { type: 'git', url: 'https://github.com/a/b' },
      type: 'module',
      exports: { '.': './src/index.mjs' },
      bin: stringForm ? binPath : { 'x-cli': binPath },
      files: ['src/'],
    }),
  )
  writeFileSync(join(d, 'src/index.mjs'), 'export const x = 1\n')
  writeFileSync(join(d, 'src/cli.mjs'), firstLine + '\nconsole.log("ok")\n')
  return d
}

test('bin 缺 node shebang 会直接报错（POSIX .bin 会被当 shell 执行）', () => {
  const r = checkPublish(makeBinPackage('src/cli.mjs', '// no shebang'))
  assert.ok(r.errors.some((x) => x.includes('缺少 node shebang')))
})

test('bin 带正确 shebang 时通过跨平台可执行性检查', () => {
  assert.deepEqual(checkPublish(makeBinPackage('src/cli.mjs')).errors, [])
})

test('bin 路径带 ./ 前缀降级为 warn（现代 npm 会自动规范化，但仍建议去掉 ./）', () => {
  const r = checkPublish(makeBinPackage('./src/cli.mjs'))
  assert.equal(
    r.errors.some((x) => x.includes('不应以 ./ 开头')),
    false,
    '不应再把 bin ./ 前缀当 error',
  )
  assert.ok(r.warnings.some((x) => x.includes('不应以 ./ 开头')))
  const c = r.checks.find((x) => x.status === 'warn' && x.name.includes('不应以 ./ 开头'))
  assert.match(c.fix, /现代 npm 会自动规范化/)
})

test('files 中以 ! 开头的排除模式不误报文件不存在', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'pc-neg-files-'))
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 3 }))
  mkdirSync(join(d, 'dist'))
  writeFileSync(join(d, 'dist', 'index.js'), 'export const ok = 1\n')
  writeFileSync(join(d, 'README.md'), '# x-neg-files\n')
  writeFileSync(
    join(d, 'package.json'),
    JSON.stringify({
      name: 'x-neg-files',
      version: '0.1.0',
      license: 'MIT',
      description: 'test',
      author: { name: 'metal-huang' },
      repository: { type: 'git', url: 'https://github.com/a/b' },
      exports: { '.': './dist/index.js' },
      files: ['README.md', 'dist/', '!**/*.map', '!docs/demo.md', '!examples/demo/node_modules'],
    }),
  )
  const r = checkPublish(d)
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.warnings, [])
})

test('--pack 使用 --ignore-scripts，审计第三方目录不触发 prepack/prepare', () => {
  const d = mkdtempSync(join(tmpdir(), 'pc-pack-safe-'))
  const marker = join(d, 'should-not-exist.txt')
  // 使用无嵌套双引号的跨平台命令：若任一生命周期脚本真的被执行，POSIX/Windows 均会真实落盘 marker。
  const trigger = `node -e "require('node:fs').writeFileSync('should-not-exist.txt','pwned')"`
  writeFileSync(join(d, 'index.js'), 'export const x = 1\n')
  writeFileSync(
    join(d, 'package.json'),
    JSON.stringify({
      name: 'x-pack-safe',
      version: '0.1.0',
      license: 'MIT',
      description: 'test',
      repository: { type: 'git', url: 'https://github.com/a/b' },
      exports: { '.': './index.js' },
      files: ['index.js'],
      scripts: {
        prepack: trigger,
        prepare: trigger,
      },
    }),
  )
  const r = checkPublish(d, { pack: true })
  assert.deepEqual(r.errors, [])
  assert.ok(r.checks.some((c) => c.status === 'ok' && c.name === 'npm pack --dry-run'))
  assert.ok(r.checks.some((c) => c.status === 'ok' && c.name === 'tarball 含入口文件'))
  assert.equal(existsSync(marker), false, '--pack 绝不能执行 prepack/prepare 脚本')

  // P2-1：相对路径与绝对路径传入 checkPublish({ pack: true }) 结果必须完全一致（不重复解析相对路径）
  const savedCwd = process.cwd()
  let rRel
  try {
    process.chdir(dirname(d))
    rRel = checkPublish(`./${basename(d)}`, { pack: true })
  } finally {
    process.chdir(savedCwd)
  }
  assert.deepEqual(rRel.errors, [])
  assert.deepEqual(
    rRel.checks.map((c) => ({ name: c.name, status: c.status, detail: c.detail })),
    r.checks.map((c) => ({ name: c.name, status: c.status, detail: c.detail })),
  )
  assert.equal(existsSync(marker), false, '相对路径 --pack 同样不得执行 prepack/prepare 脚本')
})

test('字符串形式的 bin 也执行同样的 shebang 检查', () => {
  const r = checkPublish(makeBinPackage('src/cli.mjs', '// no shebang', true))
  assert.ok(r.errors.some((x) => x.includes('缺少 node shebang')))
})

// —— client 产物按声明路径解析（与 dsh-plugin-compat 的 clientEntryPath 同一真源）——
function makeClientPackage({ exports, dshClient = { platform: 'web' }, files = [] } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'pc-client-'))
  mkdirSync(join(d, 'lib'), { recursive: true })
  const pj = {
    name: 'x-plugin',
    version: '0.1.0',
    private: false,
    license: 'MIT',
    description: 'x',
    repository: { type: 'git', url: 'https://github.com/a/b' },
    exports,
    files,
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: dshClient },
  }
  writeFileSync(join(d, 'package.json'), JSON.stringify(pj))
  writeFileSync(join(d, 'cordis.patch.yml'), '- insert: []\n')
  return d
}

test('client 入口是 lib/client.js 字符串时按声明路径通过（不再死查根 client.js）', () => {
  const d = makeClientPackage({
    exports: { '.': './index.js', './client': './lib/client.js' },
    files: ['index.js', 'lib/client.js', 'cordis.patch.yml'],
  })
  writeFileSync(join(d, 'index.js'), 'export function apply() {}\n')
  writeFileSync(join(d, 'lib', 'client.js'), '// client\n')
  const r = checkPublish(d)
  assert.deepEqual(r.errors, [])
  assert.ok(
    r.checks.some(
      (c) => c.status === 'ok' && c.name === 'client 产物' && c.detail === 'lib/client.js',
    ),
  )
})

test('client 入口是条件对象（{ default }）时按声明路径通过', () => {
  const d = makeClientPackage({
    exports: { '.': './index.js', './client': { default: './lib/client.js' } },
    files: ['index.js', 'lib/client.js', 'cordis.patch.yml'],
  })
  writeFileSync(join(d, 'index.js'), 'export function apply() {}\n')
  writeFileSync(join(d, 'lib', 'client.js'), '// client\n')
  assert.deepEqual(checkPublish(d).errors, [])
})

test('声明了 client 但产物缺失：报"client 产物缺失"且 detail 指向声明路径', () => {
  const d = makeClientPackage({
    exports: { '.': './index.js', './client': './lib/client.js' },
    files: ['index.js', 'cordis.patch.yml'],
  })
  writeFileSync(join(d, 'index.js'), 'export function apply() {}\n')
  const r = checkPublish(d)
  const miss = r.checks.find((c) => c.status === 'error' && c.name.includes('client 产物缺失'))
  assert.ok(miss, '应报 client 产物缺失')
  assert.equal(miss.detail, 'lib/client.js')
  assert.equal(r.errors.includes('client 产物缺失（UI 不显示）'), true)
})

test('只声明 dsh.client、无 exports["./client"] 时回退根 client.js', () => {
  const d = makeClientPackage({
    exports: { '.': './index.js' },
    files: ['index.js', 'client.js', 'cordis.patch.yml'],
  })
  writeFileSync(join(d, 'index.js'), 'export function apply() {}\n')
  writeFileSync(join(d, 'client.js'), '// client\n')
  const r = checkPublish(d)
  assert.deepEqual(r.errors, [])
  assert.ok(r.checks.some((c) => c.status === 'ok' && c.name === 'client 产物 client.js'))
})

test('包根目录存在多语种 README.zh-CN.md 时直接报错（含 --pack 校验）', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'pc-readme-zh-'))
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 3 }))
  writeFileSync(join(d, 'index.js'), 'export const ok = 1\n')
  writeFileSync(join(d, 'README.md'), '# English README\n')
  writeFileSync(join(d, 'README.zh-CN.md'), '# 中文 README\n')
  writeFileSync(
    join(d, 'package.json'),
    JSON.stringify({
      name: 'x-readme-zh',
      version: '0.1.0',
      license: 'MIT',
      description: 'test',
      author: { name: 'metal-huang' },
      repository: { type: 'git', url: 'https://github.com/a/b' },
      exports: { '.': './index.js' },
      files: ['index.js', 'README.md', 'README.zh-CN.md'],
    }),
  )
  const r = checkPublish(d, { pack: true })
  assert.ok(r.errors.includes('包根目录含多语种 README'))
  assert.ok(r.errors.includes('tarball 含多语种 README'))
})

test('缺 README.md 与 author 时发出 warn', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'pc-meta-warn-'))
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 3 }))
  writeFileSync(join(d, 'index.js'), 'export const ok = 1\n')
  writeFileSync(
    join(d, 'package.json'),
    JSON.stringify({
      name: 'x-meta-warn',
      version: '0.1.0',
      license: 'MIT',
      description: 'test',
      repository: { type: 'git', url: 'https://github.com/a/b' },
      exports: { '.': './index.js' },
      files: ['index.js'],
    }),
  )
  const r = checkPublish(d)
  assert.deepEqual(r.errors, [])
  assert.ok(r.warnings.includes('author'))
  assert.ok(r.warnings.includes('README.md'))
})

test('extractNpmPackReport 兼容 npm 10/11 数组、单对象与 npm 12 keyed 对象，非法结构返回 null', () => {
  const sample = {
    filename: 'x-1.0.0.tgz',
    files: [{ path: 'package.json' }, { path: 'index.js' }],
  }
  assert.deepEqual(extractNpmPackReport([sample]), sample)
  assert.deepEqual(extractNpmPackReport(sample), sample)
  assert.deepEqual(extractNpmPackReport({ '@scope/x': sample }), sample)
  assert.equal(extractNpmPackReport({}), null)
  assert.equal(extractNpmPackReport([]), null)
  assert.equal(extractNpmPackReport({ '@scope/x': { filename: 'no-files.tgz' } }), null)
  assert.equal(extractNpmPackReport(null), null)
})
