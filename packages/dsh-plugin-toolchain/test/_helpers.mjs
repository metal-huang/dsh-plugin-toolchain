import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { gzipSync } from 'node:zlib'
import { registerConnectionRoutes } from '../src/adapters/connection.mjs'
import { runCli } from '../src/cli.mjs'

const TOOLCHAIN_PKG_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

export async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function captureCli(argv) {
  const out = []
  const err = []
  const code = await runCli(argv, {
    stdout: (s) => out.push(String(s)),
    stderr: (s) => err.push(String(s)),
  })
  return { code, stdout: out.join('\n'), stderr: err.join('\n') }
}

export function buildMockTarGz(fileMap) {
  const chunks = []
  for (const [entryPath, raw] of Object.entries(fileMap)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')
    const hdr = Buffer.alloc(512, 0)
    hdr.write(entryPath, 0, 100, 'utf8')
    hdr.write('0000644\0', 100, 8, 'ascii')
    hdr.write('0000000\0', 108, 8, 'ascii')
    hdr.write('0000000\0', 116, 8, 'ascii')
    hdr.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    hdr.write('00000000000\0', 136, 12, 'ascii')
    hdr.fill(0x20, 148, 156)
    hdr[156] = 0x30
    hdr.write('ustar\0', 257, 6, 'ascii')
    hdr.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += hdr[i]
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    chunks.push(hdr, data)
    const pad = (512 - (data.length % 512)) % 512
    if (pad) chunks.push(Buffer.alloc(pad, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

export function makeMockFetch({ packuments = {}, tarballs = {}, delayMs = 0 } = {}) {
  return async (url, init = {}) => {
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, delayMs)
        init.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t)
            reject(
              init.signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }),
            )
          },
          { once: true },
        )
      })
    }
    const u = String(url)
    if (Object.hasOwn(tarballs, u)) {
      const buf = tarballs[u]
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      }
    }
    const pkgKey = decodeURIComponent(u.replace(/^https?:\/\/[^/]+\//, ''))
    if (Object.hasOwn(packuments, pkgKey)) {
      const body = packuments[pkgKey]
      return { ok: true, status: 200, json: async () => body }
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) }
  }
}

export function writeFakeCli(dir, nameBase, jsBody) {
  const scriptPath = join(dir, `${nameBase}.mjs`)
  writeFileSync(scriptPath, jsBody, 'utf8')
  if (process.platform === 'win32') {
    const cmdPath = join(dir, `${nameBase}.cmd`)
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8')
    return cmdPath
  }
  const shPath = join(dir, `${nameBase}.sh`)
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8')
  chmodSync(shPath, 0o755)
  return shPath
}

export function writeStubDshCli(
  dir,
  nameBase,
  { version = '0.3.0-rc.4', dumpStdout = '{"ok":true}', dumpStderr = '', dumpExitCode = 0 } = {},
) {
  const jsBody = [
    'const args = process.argv.slice(2)',
    `if (args.includes('--version')) { process.stdout.write(${JSON.stringify(`${version}\n`)}); process.exit(0) }`,
    dumpStdout ? `process.stdout.write(${JSON.stringify(`${dumpStdout}\n`)})` : '',
    dumpStderr ? `process.stderr.write(${JSON.stringify(`${dumpStderr}\n`)})` : '',
    `process.exit(${Number(dumpExitCode)})`,
    '',
  ]
    .filter(Boolean)
    .join('\n')
  return writeFakeCli(dir, nameBase, jsBody)
}

export function buildCleanBundleFixture(pkgName, version = '1.0.0') {
  const pkg = {
    name: pkgName,
    version,
    license: 'MIT',
    type: 'module',
    exports: { '.': './src/index.mjs', './cordis.patch.yml': './cordis.patch.yml' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    engines: { dsh: '>=0.2.2-rc.5', node: '>=22.15.0' },
    files: ['README.md', 'LICENSE', 'cordis.patch.yml', 'src/'],
  }
  const tgz = buildMockTarGz({
    'package/package.json': JSON.stringify(pkg),
    'package/README.md': `# ${pkgName}\n`,
    'package/LICENSE': 'MIT\n',
    'package/cordis.patch.yml': '- insert: []\n',
    'package/src/index.mjs': `export const name = ${JSON.stringify(pkgName)}\n`,
  })
  const baseName = pkgName.split('/').pop()
  const tarballUrl = `https://registry.npmjs.org/${pkgName}/-/${baseName}-${version}.tgz`
  return { pkg, tgz, tarballUrl }
}

export function findNodeByTestId(node, testId) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNodeByTestId(child, testId)
      if (hit) return hit
    }
    return null
  }
  if (node.props?.['data-testid'] === testId) return node
  return findNodeByTestId(node.children || [], testId)
}

export function extractNodeText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractNodeText).join('')
  return extractNodeText(node.children || [])
}

export function createStatefulVmClient(routes) {
  const code = readFileSync(join(TOOLCHAIN_PKG_DIR, 'client.js'), 'utf8')
  let loaded = null
  const states = []
  const refs = []
  const effectDeps = []
  const cleanups = []
  let sIdx = 0
  let rIdx = 0
  let eIdx = 0
  let pendingEffects = []

  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(init) {
      const idx = sIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      return [
        states[idx],
        (val) => {
          states[idx] = typeof val === 'function' ? val(states[idx]) : val
        },
      ]
    },
    useRef(init) {
      const idx = rIdx++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
    useEffect(fn, deps) {
      const idx = eIdx++
      const prev = effectDeps[idx]
      const changed =
        !prev || !deps || prev.length !== deps.length || deps.some((d, i) => !Object.is(d, prev[i]))
      if (changed) {
        effectDeps[idx] = deps ? [...deps] : null
        pendingEffects.push({ idx, fn })
      }
    },
  }

  const routeFetch = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname
    const route = routes.get(pathname)
    if (!route)
      return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 })
    return route.fetch(new Request(String(url), init))
  }

  vm.runInNewContext(code, {
    window: { __ModuleLoader__: { load: (entry) => (loaded = entry) } },
    document: { baseURI: 'http://127.0.0.1/' },
    URL,
    AbortController,
    Request,
    Response,
    fetch: routeFetch,
  })

  const slotRegs = new Map()
  const mod = loaded.factory((id) => (id === 'react' ? fakeReact : null))
  mod.apply({
    effect(fn) {
      if (typeof fn === 'function') fn()
    },
    locale: { register: () => () => {}, bind: () => (k) => k },
    slots: {
      inject: (_n, fn) => fn(),
      register: (meta, Comp) => slotRegs.set(meta.name, Comp),
    },
  })

  return {
    resetHooks() {
      for (const c of cleanups) if (typeof c === 'function') c()
      states.length = 0
      refs.length = 0
      effectDeps.length = 0
      cleanups.length = 0
    },
    render(slotName, props) {
      sIdx = 0
      rIdx = 0
      eIdx = 0
      pendingEffects = []
      const tree = slotRegs.get(slotName)(props)
      for (const ef of pendingEffects) {
        if (typeof cleanups[ef.idx] === 'function') cleanups[ef.idx]()
        cleanups[ef.idx] = ef.fn()
      }
      return tree
    },
  }
}

export async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 10))
}

export function hashTree(dir, base = '') {
  const out = {}
  for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const rel = base ? `${base}/${ent.name}` : ent.name
    const full = join(dir, ent.name)
    if (ent.isDirectory()) Object.assign(out, hashTree(full, rel))
    else if (ent.isFile()) out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex')
  }
  return out
}

export function tryFileSymlink(target, linkPath) {
  try {
    symlinkSync(target, linkPath, 'file')
    return true
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) return false
    throw err
  }
}

export function registerRouteMap(service) {
  const routes = new Map()
  const dispose = registerConnectionRoutes(
    {
      connection: {
        fetch: {
          register(def) {
            routes.set(def.path, def)
            return () => routes.delete(def.path)
          },
        },
      },
    },
    service,
  )
  return { routes, dispose }
}

export function seedFakeProfile(profDir) {
  mkdirSync(profDir, { recursive: true })
  writeFileSync(
    join(profDir, 'package.json'),
    JSON.stringify({ name: 'test-prof', dsh: { profile: { bundles: [] } } }),
  )
  writeFileSync(join(profDir, 'cordis.patch.yml'), '[]\n')
  return profDir
}

export async function mountPluginsTab(routes) {
  const vmClient = createStatefulVmClient(routes)
  const tabProps = { t: (k) => k, install() {} }
  let tree = vmClient.render('plugins.tab', tabProps)
  await flushMicrotasks()
  tree = vmClient.render('plugins.tab', tabProps)
  return { vmClient, tabProps, tree }
}

export const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

export function makeDanglingDirLink(root, linkPath) {
  const victim = join(root, `dangling-target-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(victim, { recursive: true })
  symlinkSync(victim, linkPath, DIR_LINK_TYPE)
  rmSync(victim, { recursive: true, force: true })
}

export function writeProto(
  pkgRoot,
  { pkgName, patchText, exportsMap, clientRel, clientBody } = {},
) {
  mkdirSync(pkgRoot, { recursive: true })
  const pkg = {
    name: pkgName || '@dsh-local/sample',
    version: '0.1.0',
    type: 'module',
    exports: exportsMap || { '.': './index.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify(pkg, null, 2))
  writeFileSync(join(pkgRoot, 'index.js'), 'export function apply() {}\n')
  writeFileSync(
    join(pkgRoot, 'cordis.patch.yml'),
    patchText ?? `- insert:\n    - id: ${pkg.name}:main\n      name: '${pkg.name}'\n`,
  )
  if (clientRel) {
    const abs = join(pkgRoot, clientRel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(
      abs,
      clientBody ||
        `window.__ModuleLoader__.load({ id: '${pkg.name}', factory() { return {} } })\n`,
    )
  }
}

export function seedBundle(
  pkgDir,
  { name = '@dsh-local/r2', patch, extraPkg = {}, clientJs } = {},
) {
  mkdirSync(pkgDir, { recursive: true })
  const pkg = {
    name,
    version: '0.1.0',
    type: 'module',
    exports: { '.': './index.js', ...(clientJs ? { './client': './client.js' } : {}) },
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      ...(clientJs ? { client: { platform: 'web' } } : {}),
    },
    ...extraPkg,
  }
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(pkg, null, 2))
  writeFileSync(join(pkgDir, 'index.js'), 'export function apply() {}\n')
  if (patch !== null) {
    writeFileSync(
      join(pkgDir, 'cordis.patch.yml'),
      patch ?? `- insert:\n    - id: '${name}:main'\n      name: '${name}'\n`,
    )
  }
  if (clientJs) writeFileSync(join(pkgDir, 'client.js'), clientJs)
}

export function writeSimpleBundle(dir, pkgObj, patchText, extraFiles = {}) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkgObj, null, 2))
  if (patchText !== null) {
    const patchRel =
      typeof pkgObj.dsh?.bundle?.patch === 'string'
        ? pkgObj.dsh.bundle.patch.replace(/^\.\//, '')
        : 'cordis.patch.yml'
    writeFileSync(join(dir, patchRel), patchText)
  }
  for (const [rel, body] of Object.entries(extraFiles)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, body)
  }
}

export async function postRoute(routes, path, body) {
  const res = await routes.get(path).fetch(
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  return { status: res.status, body: await res.json() }
}
