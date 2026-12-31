import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGzip, gzipSync } from 'node:zlib'
import { extractTarballSafe } from '../src/index.mjs'

const BLOCK = 512

function encodePaxRecord(key, value) {
  const body = ` ${key}=${value}\n`
  const bodyBytes = Buffer.byteLength(body, 'utf8')
  let total = bodyBytes + String(bodyBytes).length
  while (total !== bodyBytes + String(total).length) {
    total = bodyBytes + String(total).length
  }
  return Buffer.from(`${total}${body}`, 'utf8')
}

function encodePaxPayload(records) {
  return Buffer.concat(records.map(([k, v]) => encodePaxRecord(k, v)))
}

function encodeBase256Size(value) {
  const out = Buffer.alloc(12, 0)
  out[0] = 0x80
  let remaining = BigInt(value)
  for (let i = 11; i >= 1; i -= 1) {
    out[i] = Number(remaining & 0xffn)
    remaining >>= 8n
  }
  return out
}

function padToBlock(buf) {
  if (buf.length === 0) return buf
  const rem = buf.length % BLOCK
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(BLOCK - rem, 0)])
}

function buildHeader(spec) {
  const hdr = Buffer.alloc(BLOCK, 0)
  const name = spec.name ?? ''
  if (name) hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8')
  hdr.write('0000644\0', 100, 'ascii')
  hdr.write('0000000\0', 108, 'ascii')
  hdr.write('0000000\0', 116, 'ascii')
  if (spec.rawSize) {
    spec.rawSize.copy(hdr, 124, 0, Math.min(12, spec.rawSize.length))
  } else if (spec.size !== null) {
    const oct = Number(spec.size ?? 0)
      .toString(8)
      .padStart(11, '0')
    hdr.write(`${oct}\0`, 124, 'ascii')
  }
  hdr.write('00000000000\0', 136, 'ascii')
  hdr.fill(0x20, 148, 156)
  const tf = spec.typeflag === undefined ? '0' : spec.typeflag
  hdr[156] = typeof tf === 'number' ? tf : tf.charCodeAt(0)
  if (spec.linkname) {
    hdr.write(spec.linkname, 157, Math.min(100, Buffer.byteLength(spec.linkname)), 'utf8')
  }
  hdr.write('ustar\0', 257, 'ascii')
  hdr.write('00', 263, 'ascii')
  if (spec.prefix) {
    hdr.write(spec.prefix, 345, Math.min(155, Buffer.byteLength(spec.prefix)), 'utf8')
  }
  let checksum = 0
  for (let i = 0; i < BLOCK; i += 1) checksum += hdr[i]
  hdr.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return hdr
}

function packTar(entries, { trailingZeroBlocks = 2 } = {}) {
  const parts = []
  for (const spec of entries) {
    const payload =
      spec.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(spec.content)
          ? spec.content
          : Buffer.from(spec.content, 'utf8')
    const headerSize = spec.headerSize !== undefined ? spec.headerSize : payload.length
    parts.push(buildHeader({ ...spec, size: headerSize }))
    if (payload.length > 0) parts.push(padToBlock(payload))
  }
  if (trailingZeroBlocks > 0) parts.push(Buffer.alloc(BLOCK * trailingZeroBlocks, 0))
  return Buffer.concat(parts)
}

function packTgz(entries, opts) {
  return gzipSync(packTar(entries, opts))
}

function mkDest(t, label) {
  const dir = mkdtempSync(join(tmpdir(), `pc-tar-inv-${label}-`))
  t.after(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

async function buildGzipBomb(totalMiB) {
  const gzip = createGzip({ level: 1 })
  const chunks = []
  const oneMiB = Buffer.alloc(1024 * 1024, 0)
  const done = new Promise((resolve, reject) => {
    gzip.on('data', (chunk) => chunks.push(chunk))
    gzip.on('end', () => resolve(Buffer.concat(chunks)))
    gzip.on('error', reject)
  })
  for (let i = 0; i < totalMiB; i += 1) {
    if (!gzip.write(oneMiB)) {
      await new Promise((resolve) => gzip.once('drain', resolve))
    }
  }
  gzip.end()
  return done
}

test('extractTarballSafe：拦截各类 ZipSlip 路径穿越（含反斜杠、ustar prefix 与目录条目）', (t) => {
  const root = mkDest(t, 'zipslip')
  const cases = [
    { name: '../escape.txt', content: 'x' },
    { name: 'a/../../escape.txt', content: 'x' },
    { name: 'a/b/../../../escape.txt', content: 'x' },
    { name: '..', content: 'x' },
    { name: '..\\escape.txt', content: 'x' },
    { name: 'a\\..\\..\\escape.txt', content: 'x' },
    { prefix: '..', name: 'escape.txt', content: 'x' },
    { prefix: 'a/../..', name: 'escape.txt', content: 'x' },
    { name: '../evil-dir/', typeflag: '5' },
  ]
  for (let i = 0; i < cases.length; i += 1) {
    const dest = join(root, `case-${i}`)
    assert.throws(
      () => extractTarballSafe(packTgz([cases[i]]), dest),
      /路径穿越被拦截/,
      `应拦截 ZipSlip 用例 #${i}: ${JSON.stringify(cases[i])}`,
    )
  }
  assert.equal(existsSync(join(root, 'escape.txt')), false)
  assert.equal(existsSync(join(root, 'evil-dir')), false)
})

test('extractTarballSafe：拦截绝对路径、Windows 盘符/UNC、空路径与 NUL 路径，并规范化合法反斜杠路径', (t) => {
  const root = mkDest(t, 'abs-win')
  const absCases = [
    { name: '/etc/passwd', content: 'bad' },
    { name: '///etc/shadow', content: 'bad' },
    { name: '\\etc\\passwd', content: 'bad' },
    { name: '\\\\server\\share\\evil.txt', content: 'bad' },
    { name: 'C:\\evil.txt', content: 'bad' },
    { name: 'C:/evil.txt', content: 'bad' },
    { name: 'd:relative.txt', content: 'bad' },
    { prefix: '/etc', name: 'passwd', content: 'bad' },
  ]
  for (const entry of absCases) {
    assert.throws(
      () => extractTarballSafe(packTgz([entry]), join(root, 'abs-dest')),
      /绝对路径被拦截/,
      `应拦截绝对/盘符路径: ${JSON.stringify(entry)}`,
    )
  }

  // 空路径 -> 非法路径
  assert.throws(
    () => extractTarballSafe(packTgz([{ name: '', content: 'bad' }]), join(root, 'empty-name')),
    /非法路径/,
  )

  // PAX 注入含 NUL 字节的路径 -> 非法路径
  const nulPathTgz = packTgz([
    { name: 'PaxHeader', typeflag: 'x', content: encodePaxPayload([['path', 'pkg/ok\0evil.txt']]) },
    { name: 'pkg/safe.txt', content: 'bad' },
  ])
  assert.throws(() => extractTarballSafe(nulPathTgz, join(root, 'nul-path')), /非法路径/)

  // 合法反斜杠路径与 dot 根条目：规范化后安全落盘，`.` 静默忽略
  const normDest = join(root, 'norm-dest')
  const normTgz = packTgz([
    { name: './', typeflag: '5' },
    { name: '.', typeflag: '5' },
    { name: 'package\\sub\\nested\\hello.txt', content: 'win-sep-ok' },
    { name: 'package/./a//b.txt', content: 'dots-ok' },
  ])
  const res = extractTarballSafe(normTgz, normDest)
  assert.deepEqual(res.extractedFiles, ['package/sub/nested/hello.txt', 'package/a/b.txt'])
  assert.equal(
    readFileSync(join(normDest, 'package', 'sub', 'nested', 'hello.txt'), 'utf8'),
    'win-sep-ok',
  )
  assert.equal(readFileSync(join(normDest, 'package', 'a', 'b.txt'), 'utf8'), 'dots-ok')
})

test('extractTarballSafe：PAX x/g 与 GNU L/K 扩展头安全覆盖、长路径/长链接及畸形记录容错', (t) => {
  const root = mkDest(t, 'pax-gnu')

  // 1. PAX path 覆盖逃逸与绝对路径必须被拦截
  const paxAttacks = [
    ['path', '../pax-escape.txt'],
    ['path', 'a/../../pax-escape.txt'],
    ['path', '/etc/passwd'],
    ['path', 'C:\\Windows\\evil.dll'],
  ]
  for (const [k, v] of paxAttacks) {
    const tgz = packTgz([
      { name: 'PaxHeader', typeflag: 'x', content: encodePaxPayload([[k, v]]) },
      { name: 'package/innocent.txt', content: 'evil' },
    ])
    assert.throws(
      () => extractTarballSafe(tgz, join(root, 'pax-bad')),
      /路径穿越被拦截|绝对路径被拦截/,
    )
  }

  // 2. PAX linkpath 覆盖软/硬链接逃逸与 NUL 必须被拦截
  for (const badLink of ['../../escape', '/etc/passwd', 'C:\\evil', 'a\0b']) {
    const tgz = packTgz([
      { name: 'PaxHeader', typeflag: 'x', content: encodePaxPayload([['linkpath', badLink]]) },
      { name: 'package/link', typeflag: '2', linkname: './safe.txt' },
    ])
    assert.throws(() => extractTarballSafe(tgz, join(root, 'pax-bad-link')), /符号链接逃逸被拦截/)
  }

  // 3. 合法 PAX path（超 100 字节含 `=`）+ PAX size 覆盖 ustar size=0 + PAX linkpath + PAX g 全局头 + 畸形记录
  const longSegment = 'segment-'.repeat(14) + 'a=b.txt'
  const paxBody = 'hello-from-pax-size'
  const paxGoodDest = join(root, 'pax-good')
  const malformedPax = Buffer.concat([
    encodePaxRecord('path', `package/${longSegment}`),
    encodePaxRecord('size', String(Buffer.byteLength(paxBody))),
    Buffer.from('9 =noval\n', 'utf8'), // eq === 0 -> ignored
    Buffer.from('99999 path=truncated\n', 'utf8'), // pos + len > buf.length -> breaks loop
  ])
  const noSpacePax = Buffer.from('malformed-no-space', 'utf8')
  const paxGoodTgz = packTgz([
    {
      name: 'GlobalPax',
      typeflag: 'g',
      content: encodePaxPayload([['comment', 'ignored-global']]),
    },
    { name: 'BadPaxNoSpace', typeflag: 'x', content: noSpacePax },
    { name: 'package/after-nospace.txt', content: 'still-safe' },
    { name: 'PaxHeader', typeflag: 'x', content: malformedPax },
    { name: 'package/truncated-name', headerSize: 0, content: paxBody },
    {
      name: 'PaxLink',
      typeflag: 'x',
      content: encodePaxPayload([['linkpath', '../safe-target.txt']]),
    },
    { name: 'package/sub/sym', typeflag: '2', linkname: 'placeholder' },
  ])
  const paxRes = extractTarballSafe(paxGoodTgz, paxGoodDest)
  assert.deepEqual(paxRes.extractedFiles, ['package/after-nospace.txt', `package/${longSegment}`])
  assert.equal(readFileSync(join(paxGoodDest, 'package', longSegment), 'utf8'), paxBody)
  assert.deepEqual(paxRes.skippedSymlinks, [
    { path: 'package/sub/sym', target: '../safe-target.txt', type: 'symlink' },
  ])

  // 4. GNU LongName (L) 与 GNU LongLink (K)：恶意覆盖被拒，合法长路径/长链接放行且链接不落地
  const gnuEvilName = packTgz([
    { name: '././@LongLink', typeflag: 'L', content: '../../gnu-escape.txt\0' },
    { name: 'package/safe.txt', content: 'bad' },
  ])
  assert.throws(() => extractTarballSafe(gnuEvilName, join(root, 'gnu-l-bad')), /路径穿越被拦截/)

  const gnuEvilLink = packTgz([
    { name: '././@LongLink', typeflag: 'K', content: '../../../etc/passwd\0' },
    { name: 'package/link', typeflag: '2', linkname: 'ok.txt' },
  ])
  assert.throws(
    () => extractTarballSafe(gnuEvilLink, join(root, 'gnu-k-bad')),
    /符号链接逃逸被拦截/,
  )

  const gnuDest = join(root, 'gnu-good')
  const gnuLongRel = `package/${'deep/'.repeat(22)}leaf.txt`
  const gnuGoodTgz = packTgz([
    { name: '././@LongLink', typeflag: 'L', content: `${gnuLongRel}\0` },
    { name: 'package/short', content: 'gnu-long-ok' },
    { name: '././@LongLink', typeflag: 'K', content: '../inside-target.txt\0' },
    { name: 'package/sub/gnu-sym', typeflag: '2', linkname: 'x' },
  ])
  const gnuRes = extractTarballSafe(gnuGoodTgz, gnuDest)
  assert.deepEqual(gnuRes.extractedFiles, [gnuLongRel])
  assert.equal(readFileSync(join(gnuDest, ...gnuLongRel.split('/')), 'utf8'), 'gnu-long-ok')
  assert.deepEqual(gnuRes.skippedSymlinks, [
    { path: 'package/sub/gnu-sym', target: '../inside-target.txt', type: 'symlink' },
  ])
  assert.equal(existsSync(join(gnuDest, 'package', 'sub', 'gnu-sym')), false)
})

test('extractTarballSafe：symlink(2) 与 hardlink(1) 逃逸/空/绝对路径拦截，且合法相对链接绝不落地', (t) => {
  const root = mkDest(t, 'links')
  const badLinks = [
    { name: 'link', typeflag: '2', linkname: '..' },
    { name: 'link', typeflag: '2', linkname: '../outside' },
    { name: 'a/link', typeflag: '2', linkname: 'sub/../../../outside' },
    { name: 'a/link', typeflag: '2', linkname: '/etc/passwd' },
    { name: 'a/link', typeflag: '2', linkname: '\\etc\\passwd' },
    { name: 'a/link', typeflag: '2', linkname: 'C:\\Windows\\win.ini' },
    { name: 'a/link', typeflag: '2', linkname: '' },
    // hardlink 目标相对于归档根，而非条目父目录
    { name: 'a/b/hl', typeflag: '1', linkname: '../outside' },
    { name: 'a/b/hl', typeflag: '1', linkname: '/etc/passwd' },
    { name: 'a/b/hl', typeflag: '1', linkname: 'D:\\secret' },
    { name: 'a/b/hl', typeflag: '1', linkname: '' },
  ]
  for (const entry of badLinks) {
    assert.throws(
      () => extractTarballSafe(packTgz([entry]), join(root, 'bad-link')),
      /符号链接逃逸被拦截/,
      `应拦截非法链接: ${JSON.stringify(entry)}`,
    )
  }

  // 归档内合法相对软链与硬链：记录在 skippedSymlinks 中，但不创建 OS 链接
  const okDest = join(root, 'ok-links')
  const okTgz = packTgz([
    { name: 'package/real.txt', content: 'real-data' },
    { name: 'package/sub/rel-sym', typeflag: '2', linkname: '../real.txt' },
    { name: 'package/sub/rel-hard', typeflag: '1', linkname: 'package/real.txt' },
  ])
  const out = extractTarballSafe(okTgz, okDest)
  assert.deepEqual(out.extractedFiles, ['package/real.txt'])
  assert.deepEqual(out.skippedSymlinks, [
    { path: 'package/sub/rel-sym', target: '../real.txt', type: 'symlink' },
    { path: 'package/sub/rel-hard', target: 'package/real.txt', type: 'hardlink' },
  ])
  assert.throws(() => lstatSync(join(okDest, 'package', 'sub', 'rel-sym')), { code: 'ENOENT' })
  assert.throws(() => lstatSync(join(okDest, 'package', 'sub', 'rel-hard')), { code: 'ENOENT' })
})

test('extractTarballSafe：重复/嵌套目录、ustar prefix、V7 空 typeflag 与特殊设备条目', (t) => {
  const root = mkDest(t, 'dirs-types')
  const dest = join(root, 'out')
  const tgz = packTgz(
    [
      { name: 'package/', typeflag: '5' },
      { name: 'package/sub/', typeflag: '5' },
      { name: 'package/sub/', typeflag: '5' },
      { name: 'package/sub/deep/', typeflag: '5' },
      { prefix: 'package/sub/deep', name: 'prefixed.txt', content: 'from-prefix' },
      { name: 'package/v7.txt', typeflag: 0, content: 'v7-regular' },
      { name: 'package/ignored-fifo', typeflag: '6' },
      { name: 'package/ignored-chr', typeflag: '3' },
    ],
    { trailingZeroBlocks: 0 },
  )
  const out = extractTarballSafe(tgz, dest)
  assert.equal(statSync(join(dest, 'package', 'sub', 'deep')).isDirectory(), true)
  assert.deepEqual(out.extractedFiles, ['package/sub/deep/prefixed.txt', 'package/v7.txt'])
  assert.equal(
    readFileSync(join(dest, 'package', 'sub', 'deep', 'prefixed.txt'), 'utf8'),
    'from-prefix',
  )
  assert.equal(readFileSync(join(dest, 'package', 'v7.txt'), 'utf8'), 'v7-regular')
  assert.equal(existsSync(join(dest, 'package', 'ignored-fifo')), false)
  assert.equal(existsSync(join(dest, 'package', 'ignored-chr')), false)

  // 即使是被忽略的特殊 typeflag，路径穿越也必须先被拦截
  assert.throws(
    () => extractTarballSafe(packTgz([{ name: '../bad-fifo', typeflag: '6' }]), join(root, 'fifo')),
    /路径穿越被拦截/,
  )
})

test('extractTarballSafe：拒绝非法 gzip、畸形/越界/负长度条目、base-256 越界与超大解压炸弹', async (t) => {
  const root = mkDest(t, 'invalid-size')

  // 1. 非法 gzip 数据
  for (const badGzip of [
    Buffer.from('not a gzip stream'),
    Buffer.alloc(0),
    Buffer.from([0x1f, 0x8b, 0x08]),
    gzipSync(Buffer.from('valid')).subarray(0, 10),
  ]) {
    assert.throws(() => extractTarballSafe(badGzip, join(root, 'bad-gz')))
  }

  // 2. GNU base-256 合法小尺寸正常解包
  const base256Dest = join(root, 'b256-ok')
  const b256Content = 'binary-size-ok'
  const b256Tgz = packTgz([
    {
      name: 'package/b256.txt',
      rawSize: encodeBase256Size(Buffer.byteLength(b256Content)),
      content: b256Content,
    },
  ])
  const b256Out = extractTarballSafe(b256Tgz, base256Dest)
  assert.deepEqual(b256Out.extractedFiles, ['package/b256.txt'])
  assert.equal(readFileSync(join(base256Dest, 'package', 'b256.txt'), 'utf8'), b256Content)

  // 3a. PAX size 必须匹配 /^\d+$/：空串、负数、非数字、小数、含空格均直接报错（防 Number('')===0 偏移错位）
  for (const rawSize of ['', '-5', 'not-num', '12.5', ' 10']) {
    const tgz = packTgz([
      { name: 'PaxSizeBad', typeflag: 'x', content: encodePaxPayload([['size', rawSize]]) },
      { name: 'pkg/a', content: 'hi' },
    ])
    assert.throws(
      () => extractTarballSafe(tgz, join(root, 'bad-pax-size')),
      /PAX size 非法/,
      `应拒绝非法 PAX size: ${JSON.stringify(rawSize)}`,
    )
  }

  // 3b. 各种越界/非法 ustar size 与超长数字 PAX size
  const badSizeTgzs = [
    packTgz([{ name: 'pkg/huge-b256', rawSize: encodeBase256Size(1024 * 1024 * 1024) }]),
    packTgz([{ name: 'pkg/neg-b256', rawSize: Buffer.alloc(12, 0xff) }]),
    packTgz([{ name: 'pkg/nan-oct', rawSize: Buffer.from('zzzzzzzzzzz\0', 'ascii') }]),
    packTgz([{ name: 'pkg/neg-oct', rawSize: Buffer.from('-0000000001\0', 'ascii') }]),
    packTgz([{ name: 'pkg/trunc', headerSize: 4096, content: 'short' }]),
    packTgz([
      { name: 'PaxSizeOver', typeflag: 'x', content: encodePaxPayload([['size', '999999']]) },
      { name: 'pkg/a', content: 'hi' },
    ]),
  ]
  for (const tgz of badSizeTgzs) {
    assert.throws(() => extractTarballSafe(tgz, join(root, 'bad-size')), /条目长度异常/)
  }

  // 4. 全零空尺寸字段与纯零块归档安全返回空列表
  const zeroSizeTgz = packTgz([{ name: 'pkg/empty.txt', size: null, headerSize: null }])
  const zeroOut = extractTarballSafe(zeroSizeTgz, join(root, 'zero-size'))
  assert.deepEqual(zeroOut.extractedFiles, ['pkg/empty.txt'])

  // 5. 超出 MAX_DECOMPRESSED_BYTES (256 MiB) 的 gzip 解压炸弹必须被拒绝
  const bomb = await buildGzipBomb(257)
  assert.throws(
    () => extractTarballSafe(bomb, join(root, 'bomb')),
    (err) => err instanceof RangeError || err?.code === 'ERR_BUFFER_TOO_LARGE',
  )
})
