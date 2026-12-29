import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  CONNECTION_ROUTES,
  CREATED_PLUGINS_DIR,
  apply,
  applyCreate,
  applyGraduate,
  createToolchainService,
  createToolchainTools,
  formatTiersSummary,
  listCreatedPrototypes,
  planGraduate,
  registerConnectionRoutes,
  runDiagnose,
  runVerify,
} from '../src/index.mjs'
import {
  isCaseInsensitivePlatform,
  isSameOrSubpath,
  normalizePathForCompare,
} from '../src/project/plan.mjs'
import {
  createStatefulVmClient,
  extractNodeText,
  findNodeByTestId,
  flushMicrotasks,
  withTempDir,
  writeFakeCli,
  writeStubDshCli,
} from './_helpers.mjs'

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

function hashTree(dir, base = '') {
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

function tryFileSymlink(target, linkPath) {
  try {
    symlinkSync(target, linkPath, 'file')
    return true
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) return false
    throw err
  }
}

function makeDanglingDirLink(root, linkPath) {
  const victim = join(root, `dangling-target-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(victim, { recursive: true })
  symlinkSync(victim, linkPath, DIR_LINK_TYPE)
  rmSync(victim, { recursive: true, force: true })
}

function writeProto(pkgRoot, { pkgName, patchText, exportsMap, clientRel, clientBody } = {}) {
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

function registerRouteMap(service) {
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

async function postRoute(routes, path, body) {
  const res = await routes.get(path).fetch(
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  return { status: res.status, body: await res.json() }
}

describe('P0-1: graduate destination overlap, alias, subpath, and dangling-link guards', () => {
  it('blocks overlap, case-variant, symlink alias, subpath, and dangling targets even with --force without altering source', async () => {
    await withTempDir('tc-p01-', (root) => {
      const ws = join(root, 'ws')
      const protoDir = join(ws, CREATED_PLUGINS_DIR, 'alpha')
      const bundleDir = join(protoDir, 'bundle')
      writeProto(bundleDir, { pkgName: '@dsh-local/alpha' })
      const beforeHashes = hashTree(protoDir)

      const assertBlocked = (targetDir, opts = {}) => {
        for (const force of [false, true]) {
          assert.throws(
            () =>
              applyGraduate({
                workspaceDir: ws,
                prototypeId: 'alpha',
                targetDir,
                name: 'dsh-alpha',
                force,
                ...opts,
              }),
            /Refusing|symbolic link|dangling|cannot be the same|inside/i,
          )
        }
      }

      // 1. Same dir / subpath inside protoDir & bundle/
      assertBlocked(protoDir)
      assertBlocked(bundleDir)
      assertBlocked(join(protoDir, 'nested-out'))
      assertBlocked(join(bundleDir, 'sub-out'))

      // 2. Symlink / junction alias pointing to protoDir & bundle/
      const aliasProto = join(root, 'alias-proto')
      symlinkSync(protoDir, aliasProto, DIR_LINK_TYPE)
      assertBlocked(aliasProto)
      assertBlocked(join(aliasProto, 'sub'))

      // 3. Windows case-variant alias (+ platform compare semantics check)
      if (process.platform === 'win32') {
        const toggled = protoDir.replace('alpha', 'ALPHA')
        assertBlocked(toggled)
        assertBlocked(join(toggled, 'BUNDLE'))
      }
      assert.equal(isCaseInsensitivePlatform('win32'), true)
      assert.equal(isCaseInsensitivePlatform('darwin'), true)
      assert.equal(isCaseInsensitivePlatform('linux'), false)
      assert.equal(isSameOrSubpath('/tmp/Alpha', '/tmp/alpha', 'linux'), false)
      assert.notEqual(
        normalizePathForCompare('/tmp/Alpha', 'linux'),
        normalizePathForCompare('/tmp/alpha', 'linux'),
      )

      // 4. Dangling destination root & dangling ancestor
      const danglingRoot = join(root, 'dangling-dest')
      makeDanglingDirLink(root, danglingRoot)
      assertBlocked(danglingRoot)
      assertBlocked(join(danglingRoot, 'child'))

      // 5. Existing clean target containing dangling subdir or file symlink
      const dirtyDest = join(root, 'dirty-dest')
      mkdirSync(dirtyDest, { recursive: true })
      makeDanglingDirLink(root, join(dirtyDest, 'src'))
      writeProto(join(bundleDir, 'src'), { pkgName: '@dsh-local/alpha' })
      const afterSrcAdded = hashTree(protoDir)
      const dirtyPlan = planGraduate({
        workspaceDir: ws,
        prototypeId: 'alpha',
        targetDir: dirtyDest,
        name: 'dsh-alpha',
        force: true,
      })
      assert.equal(dirtyPlan.ok, false)
      assert.ok(dirtyPlan.conflicts.some((c) => c.fatal === true))
      assert.throws(() =>
        applyGraduate({
          workspaceDir: ws,
          prototypeId: 'alpha',
          targetDir: dirtyDest,
          name: 'dsh-alpha',
          force: true,
        }),
      )

      // 6. Dangling file symlink for package.json (when OS permits file symlinks)
      const fileLinkDest = join(root, 'file-link-dest')
      mkdirSync(fileLinkDest, { recursive: true })
      if (tryFileSymlink(join(root, 'does-not-exist.json'), join(fileLinkDest, 'package.json'))) {
        const fp = planGraduate({
          workspaceDir: ws,
          prototypeId: 'alpha',
          targetDir: fileLinkDest,
          name: 'dsh-alpha',
          force: true,
        })
        assert.equal(fp.ok, false)
        assert.ok(fp.conflicts.some((c) => c.path === 'package.json' && c.fatal === true))
      }

      assert.deepEqual(hashTree(protoDir), afterSrcAdded)
      for (const [k, v] of Object.entries(beforeHashes)) {
        assert.equal(afterSrcAdded[k], v, `original file ${k} must remain untouched`)
      }
    })
  })
})

describe('P1-1: verify worker env forwarding (DRY_RUN/NO_SWEEP/DSH_CLI/--channel) & V2 dryRun', () => {
  it('forwards DSH_E2E_DRY_RUN, DSH_E2E_NO_SWEEP, DSH_CLI, and --channel to V3 and marks V2 dryRun cleanup as planned', async () => {
    await withTempDir('tc-p11-', async (root) => {
      const proj = join(root, 'e2e-proj')
      applyCreate({ dir: proj, name: 'dsh-p11-demo', template: 'host-tool', profile: 'e2e' })

      const recordPath = join(root, 'e2e-capture.json')
      const fakeE2eDir = join(proj, 'node_modules', 'dsh-plugin-e2e')
      mkdirSync(join(fakeE2eDir, 'bin'), { recursive: true })
      writeFileSync(
        join(fakeE2eDir, 'package.json'),
        JSON.stringify({
          name: 'dsh-plugin-e2e',
          version: '0.1.0',
          main: './index.mjs',
          bin: './bin/dsh-plugin-e2e.mjs',
        }),
      )
      writeFileSync(join(fakeE2eDir, 'index.mjs'), 'export default {}\n')
      writeFileSync(
        join(fakeE2eDir, 'bin', 'dsh-plugin-e2e.mjs'),
        `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  env: {
    DSH_E2E_DRY_RUN: process.env.DSH_E2E_DRY_RUN ?? null,
    DSH_E2E_NO_SWEEP: process.env.DSH_E2E_NO_SWEEP ?? null,
    DSH_CLI: process.env.DSH_CLI ?? null,
    DSH_E2E_CHANNEL: process.env.DSH_E2E_CHANNEL ?? null,
  },
}))
console.log('stub e2e ok')
`,
      )

      const stubDsh = writeStubDshCli(root, 'dsh-p11', {
        version: '0.4.0-rc.1',
        dumpStdout: '- id: dsh-p11-demo:main\n  name: dsh-p11-demo',
      })

      const prevEnv = {
        DSH_E2E_DRY_RUN: process.env.DSH_E2E_DRY_RUN,
        DSH_E2E_NO_SWEEP: process.env.DSH_E2E_NO_SWEEP,
        DSH_E2E_CHANNEL: process.env.DSH_E2E_CHANNEL,
      }
      let keptHome = null
      try {
        process.env.DSH_E2E_DRY_RUN = '1'
        process.env.DSH_E2E_NO_SWEEP = '1'
        process.env.DSH_E2E_CHANNEL = 'chrome'

        const rep = await runVerify({ dir: proj, stages: ['load', 'e2e'], dshCli: stubDsh })
        keptHome = rep.results.load.cleanup?.home || null
        assert.equal(rep.results.load.cleanup.status, 'planned', JSON.stringify(rep.results.load))
        assert.equal(rep.results.load.status, 'passed', JSON.stringify(rep.results.load))
        assert.equal(rep.results.e2e.status, 'passed', JSON.stringify(rep.results.e2e))
        assert.equal(rep.ok, true)

        const captured = JSON.parse(readFileSync(recordPath, 'utf8'))
        assert.equal(captured.env.DSH_E2E_DRY_RUN, '1')
        assert.equal(captured.env.DSH_E2E_NO_SWEEP, '1')
        assert.equal(captured.env.DSH_CLI, stubDsh)
        assert.equal(captured.env.DSH_E2E_CHANNEL, 'chrome')
        const chIdx = captured.argv.indexOf('--channel')
        assert.ok(chIdx >= 0 && captured.argv[chIdx + 1] === 'chrome')
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
        if (keptHome) rmSync(keptHome, { recursive: true, force: true })
      }
    })
  })
})

describe('P1-2: prototype containment, broken bundle refusal, symlink handling, and packages/ guard', () => {
  it('enforces containment on .dsh-created-plugins, prototypeId, broken bundle/, in-package links, and packages/', async () => {
    await withTempDir('tc-p12-', (root) => {
      const outside = join(root, 'outside')
      writeProto(join(outside, 'secret-proto'), { pkgName: '@dsh-local/secret' })

      // 1. .dsh-created-plugins is a symlink -> both list and direct graduate throw
      const wsSymRoot = join(root, 'ws-sym-root')
      mkdirSync(wsSymRoot, { recursive: true })
      symlinkSync(outside, join(wsSymRoot, CREATED_PLUGINS_DIR), DIR_LINK_TYPE)
      assert.throws(
        () => listCreatedPrototypes({ workspaceDir: wsSymRoot }),
        /symbolic link|escapes/i,
      )
      assert.throws(
        () =>
          planGraduate({
            workspaceDir: wsSymRoot,
            prototypeId: 'secret-proto',
            targetDir: join(root, 'out-1'),
            name: 'dsh-secret',
          }),
        /symbolic link|escapes/i,
      )

      // 2. Direct prototypeId symlink -> skipped in list & blocked in direct graduate
      const ws = join(root, 'ws-main')
      const createdDir = join(ws, CREATED_PLUGINS_DIR)
      mkdirSync(createdDir, { recursive: true })
      symlinkSync(join(outside, 'secret-proto'), join(createdDir, 'linked-id'), DIR_LINK_TYPE)
      assert.throws(
        () =>
          planGraduate({
            workspaceDir: ws,
            prototypeId: 'linked-id',
            targetDir: join(root, 'out-2'),
            name: 'dsh-linked',
          }),
        /symbolic link|escapes/i,
      )

      // 3. Broken bundle/ with valid outer draft package.json -> NEVER falls back to root
      const brokenMissing = join(createdDir, 'broken-missing')
      writeProto(brokenMissing, { pkgName: '@dsh-local/outer-draft' })
      mkdirSync(join(brokenMissing, 'bundle'), { recursive: true })

      const brokenLink = join(createdDir, 'broken-link')
      writeProto(brokenLink, { pkgName: '@dsh-local/outer-draft-2' })
      symlinkSync(join(outside, 'secret-proto'), join(brokenLink, 'bundle'), DIR_LINK_TYPE)

      const listing = listCreatedPrototypes({ workspaceDir: ws })
      const mItem = listing.prototypes.find((p) => p.id === 'broken-missing')
      const lItem = listing.prototypes.find((p) => p.id === 'broken-link')
      assert.equal(mItem.deliveryLayout, 'broken-bundle')
      assert.equal(mItem.valid, false)
      assert.ok(mItem.invalidReason)
      assert.equal(lItem.deliveryLayout, 'broken-bundle')
      assert.equal(lItem.valid, false)
      assert.throws(
        () =>
          planGraduate({
            workspaceDir: ws,
            prototypeId: 'broken-missing',
            targetDir: join(root, 'out-3'),
            name: 'dsh-bm',
          }),
        /Cannot graduate prototype.*bundle/i,
      )
      assert.throws(
        () =>
          planGraduate({
            workspaceDir: ws,
            prototypeId: 'broken-link',
            targetDir: join(root, 'out-4'),
            name: 'dsh-bl',
          }),
        /Cannot graduate prototype.*bundle/i,
      )

      // 4. Escaping dir symlink inside packageDir -> refused; relative in-package file symlink -> materialized
      const escapeProto = join(createdDir, 'has-escape-link')
      writeProto(join(escapeProto, 'bundle'), { pkgName: '@dsh-local/esc' })
      symlinkSync(outside, join(escapeProto, 'bundle', 'linked-dir'), DIR_LINK_TYPE)
      assert.throws(
        () =>
          planGraduate({
            workspaceDir: ws,
            prototypeId: 'has-escape-link',
            targetDir: join(root, 'out-5'),
            name: 'dsh-esc',
          }),
        /directory symbolic link|symbolic link/i,
      )

      const inPkgProto = join(createdDir, 'in-pkg-link')
      const inPkgBundle = join(inPkgProto, 'bundle')
      writeProto(inPkgBundle, { pkgName: '@dsh-local/inpkg' })
      writeFileSync(join(inPkgBundle, 'notes.txt'), 'hello-link\n')
      if (tryFileSymlink('notes.txt', join(inPkgBundle, 'alias.txt'))) {
        const inPkgPlan = planGraduate({
          workspaceDir: ws,
          prototypeId: 'in-pkg-link',
          targetDir: join(root, 'out-6'),
          name: 'dsh-inpkg',
        })
        assert.equal(inPkgPlan.ok, true)
        assert.ok(inPkgPlan.files.some((f) => f.path === 'alias.txt'))
        assert.ok(inPkgPlan.warnings.some((w) => w.code === 'materialized-in-package-symlink'))
      }

      // 5. packages/ symlink escaping workspace -> excluded by ToolchainService
      const wsPkgEsc = join(root, 'ws-pkg-esc')
      mkdirSync(join(wsPkgEsc, 'packages'), { recursive: true })
      const externalPkg = join(outside, 'ext-plugin')
      applyCreate({ dir: externalPkg, name: 'dsh-ext-secret', template: 'host-tool' })
      symlinkSync(externalPkg, join(wsPkgEsc, 'packages', 'ext-plugin'), DIR_LINK_TYPE)
      const svc = createToolchainService({ allowedWorkspaces: [wsPkgEsc] })
      const ov = svc.getOverview()
      assert.equal(
        ov.projects.some((p) => p.name === 'dsh-ext-secret'),
        false,
        'escaping symlink under packages/ must be excluded',
      )
    })
  })
})

describe('P1-3: JSON/flow cordis.patch.yml migration, exports["./client"] resolution, and unmigrated block', () => {
  it('migrates JSON array, flow YAML, custom exports["./client"], and blocks unmigrated cordis.patch.yml', async () => {
    await withTempDir('tc-p13-', (root) => {
      const ws = join(root, 'ws')
      const base = join(ws, CREATED_PLUGINS_DIR)

      // 1. JSON array patch + custom exports["./client"]
      const jsonProto = join(base, 'json-p', 'bundle')
      writeProto(jsonProto, {
        pkgName: '@dsh-local/json-p',
        patchText: JSON.stringify([
          {
            insert: [
              {
                id: '@dsh-local/json-p:main',
                name: '@dsh-local/json-p',
                config: { id: '@dsh-local/json-p:keep', name: '@dsh-local/json-p' },
              },
            ],
          },
        ]),
        exportsMap: { '.': './index.js', './client': { import: './dist/panel.js' } },
        clientRel: 'dist/panel.js',
      })
      const jsonOut = join(root, 'out-json')
      applyGraduate({
        workspaceDir: ws,
        prototypeId: 'json-p',
        targetDir: jsonOut,
        name: 'dsh-json-grad',
      })
      const migratedJson = JSON.parse(readFileSync(join(jsonOut, 'cordis.patch.yml'), 'utf8'))
      assert.equal(migratedJson[0].insert[0].id, 'dsh-json-grad:main')
      assert.equal(migratedJson[0].insert[0].name, 'dsh-json-grad')
      assert.equal(migratedJson[0].insert[0].config.name, '@dsh-local/json-p')
      assert.match(readFileSync(join(jsonOut, 'dist', 'panel.js'), 'utf8'), /id: 'dsh-json-grad'/)

      // 2. Flow YAML patch
      const flowProto = join(base, 'flow-p', 'bundle')
      writeProto(flowProto, {
        pkgName: '@dsh-local/flow-p',
        patchText: `- insert: [{ id: "@dsh-local/flow-p:main", name: "@dsh-local/flow-p" }]\n`,
      })
      const flowOut = join(root, 'out-flow')
      applyGraduate({
        workspaceDir: ws,
        prototypeId: 'flow-p',
        targetDir: flowOut,
        name: 'dsh-flow-grad',
      })
      const migratedFlow = readFileSync(join(flowOut, 'cordis.patch.yml'), 'utf8')
      assert.match(migratedFlow, /id:\s*"dsh-flow-grad:main"/)
      assert.match(migratedFlow, /name:\s*"dsh-flow-grad"/)

      // 3. Unmigratable cordis.patch.yml referencing oldPkgName -> blocking conflict
      const badProto = join(base, 'unmig-p', 'bundle')
      writeProto(badProto, {
        pkgName: '@dsh-local/unmig-p',
        patchText: `custom:\n  module: "@dsh-local/unmig-p"\n`,
      })
      const badPlan = planGraduate({
        workspaceDir: ws,
        prototypeId: 'unmig-p',
        targetDir: join(root, 'out-unmig'),
        name: 'dsh-unmig-grad',
      })
      assert.equal(badPlan.ok, false)
      assert.ok(badPlan.conflicts.some((c) => c.path === 'cordis.patch.yml' && c.fatal === true))
    })
  })
})

describe('P1-4: V2 spyCtx.tools.register bidirectional alignment with DSH 0.4.0-rc.1', () => {
  it('accepts blank description with warning and rejects run_code, bad timeoutMs, bad presentationMeta, bad schema.type, and duplicates', async () => {
    await withTempDir('tc-p14-', async (root) => {
      const stubDsh = writeStubDshCli(root, 'dsh-p14', {
        version: '0.4.0-rc.1',
        dumpStdout: '- id: dsh-p14:main\n  name: dsh-p14',
      })
      const proj = join(root, 'p14')
      applyCreate({ dir: proj, name: 'dsh-p14', template: 'host-tool' })
      const runIndex = async (code) => {
        writeFileSync(join(proj, 'index.js'), code)
        return runVerify({ dir: proj, stages: ['load'], dshCli: stubDsh })
      }
      const validBody =
        "parameters: { type: 'object', properties: {} }, output: { schema: { type: 'object', properties: {} }, render: () => [] }, async execute() { return {} }"

      // 1. Blank description accepted with warning
      const blankRep = await runIndex(
        `export function apply(ctx) { ctx.tools?.register({ name: 'blank_desc_tool', description: '', ${validBody} }) }\n`,
      )
      assert.equal(blankRep.ok, true)
      assert.ok(
        blankRep.results.load.layers.plugin.warnings.some(
          (w) => w.code === 'blank-tool-description',
        ),
      )

      // 2. Rejected cases
      const invalidCases = [
        [
          'run_code',
          `export function apply(ctx) { ctx.tools?.register({ name: 'run_code', description: 'x', ${validBody} }) }\n`,
          /reserved/i,
        ],
        [
          'timeoutMs: 0',
          `export function apply(ctx) { ctx.tools?.register({ name: 'bad_to', description: 'x', timeoutMs: 0, ${validBody} }) }\n`,
          /timeoutMs/i,
        ],
        [
          'presentationMeta',
          `export function apply(ctx) { ctx.tools?.register({ name: 'bad_pm', description: 'x', parameters: { type: 'object', properties: {} }, output: { schema: { type: 'object', properties: {} }, render: () => [], presentationMeta: 'nope' }, async execute() { return {} } }) }\n`,
          /presentationMeta|output/i,
        ],
        [
          'invalid schema.type',
          `export function apply(ctx) { ctx.tools?.register({ name: 'bad_type', description: 'x', parameters: { type: 'object', properties: { a: { type: 'bogus' } } }, output: { schema: { type: 'object', properties: {} }, render: () => [] }, async execute() { return {} } }) }\n`,
          /Unsupported JSON schema/i,
        ],
        [
          'duplicate tool name',
          `export function apply(ctx) { const d = { name: 'dup_t', description: 'x', ${validBody} }; ctx.tools?.register(d); ctx.tools?.register(d) }\n`,
          /Duplicate tool/i,
        ],
      ]
      for (const [label, code, pattern] of invalidCases) {
        const rep = await runIndex(code)
        assert.equal(rep.results.load.status, 'failed', `${label} must fail V2 load`)
        assert.equal(rep.results.load.layers.plugin.hostActivated, false)
        assert.match(rep.results.load.layers.plugin.error || '', pattern)
      }
    })
  })
})

describe('P1-5: workspace validation, getter isolation, targetName guard, UI whitelist & error redaction', () => {
  it('isolates throwing workspace getters, ignores relative paths, blocks invalid targetName, redacts 400 errors, and whitelists project-plan fields', async () => {
    await withTempDir('tc-p15-', async (root) => {
      const goodWs = join(root, 'good-ws-unique-token-991')
      mkdirSync(join(goodWs, CREATED_PLUGINS_DIR, 'demo', 'bundle'), { recursive: true })
      writeProto(join(goodWs, CREATED_PLUGINS_DIR, 'demo', 'bundle'), {
        pkgName: '@dsh-local/demo',
      })
      writeFileSync(
        join(goodWs, CREATED_PLUGINS_DIR, 'demo', 'bundle', 'index.js'),
        "export const secret = '@dsh-local/demo'\n",
      )

      const routes = new Map()
      const fakeCtx = {
        inject(deps, fn) {
          if (deps.includes('connection')) fn(fakeCtx)
        },
        connection: {
          fetch: {
            register(def) {
              routes.set(def.path, def)
              return () => routes.delete(def.path)
            },
          },
        },
        get(key) {
          if (key !== 'workspaceRegistry') return null
          const brokenWs = {}
          Object.defineProperty(brokenWs, 'defaultEnvironmentId', {
            get() {
              throw new Error('getter exploded')
            },
          })
          return {
            list: () => [
              brokenWs,
              { defaultEnvironmentId: 'env-rel' },
              { defaultEnvironmentId: 'env-good' },
            ],
            environments: {
              get(id) {
                if (id === 'env-rel') return { resources: [{ kind: 'dir', path: '.' }] }
                if (id === 'env-good') return { resources: [{ kind: 'dir', path: goodWs }] }
                return null
              },
            },
          }
        },
      }
      apply(fakeCtx, { skills: false, tools: false, ui: true })

      // 1. Throwing getter isolated & "." ignored -> only goodWs returned
      const ov = await postRoute(routes, CONNECTION_ROUTES.overview, {})
      assert.equal(ov.status, 200)
      assert.equal(ov.body.workspaces.length, 1)
      const wsId = ov.body.workspaces[0].workspaceId

      // 2. Invalid targetName rejected with 400
      for (const badName of ['', '.', '..', 'a/b', 'a\\b']) {
        const res = await postRoute(routes, CONNECTION_ROUTES.projectPlan, {
          action: 'create',
          workspaceId: wsId,
          name: 'dsh-ok',
          targetName: badName,
        })
        assert.equal(res.status, 400, `targetName=${JSON.stringify(badName)} must return 400`)
      }

      // 3. Missing prototypeId returns 400 with ZERO absolute workspace path leak
      const missRes = await postRoute(routes, CONNECTION_ROUTES.projectPlan, {
        action: 'graduate',
        workspaceId: wsId,
        prototypeId: 'nonexistent-proto',
        name: 'dsh-miss',
      })
      assert.equal(missRes.status, 400)
      assert.equal(JSON.stringify(missRes.body).includes('good-ws-unique-token-991'), false)

      // 4. Graduate HTTP 200 response strictly whitelisted (no snippet/dir/packageDir/preserved*)
      const okRes = await postRoute(routes, CONNECTION_ROUTES.projectPlan, {
        action: 'graduate',
        workspaceId: wsId,
        prototypeId: 'demo',
        name: 'dsh-demo-out',
      })
      assert.equal(okRes.status, 200)
      assert.equal(okRes.body.workspaceId, wsId)
      assert.ok(okRes.body.workspaceLabel)
      assert.equal(Object.hasOwn(okRes.body, 'dir'), false)
      assert.equal(Object.hasOwn(okRes.body, 'packageDir'), false)
      assert.equal(Object.hasOwn(okRes.body, 'preservedScripts'), false)
      assert.equal(Object.hasOwn(okRes.body, 'preservedDevDependencies'), false)
      for (const u of okRes.body.unresolvedReferences) {
        assert.equal(Object.hasOwn(u, 'snippet'), false)
      }
    })
  })
})

describe('P1-6: multi-workspace UI selector, workspace hint, outer-source warning, and conflict rendering', () => {
  it('switches workspace to find ws2 bundle prototype, shows warning/workspace hint, and hides command on conflicts', async () => {
    await withTempDir('tc-p16-', async (root) => {
      const ws1 = join(root, 'ws-empty')
      const ws2 = join(root, 'ws-proto-home')
      mkdirSync(ws1, { recursive: true })
      const protoDir = join(ws2, CREATED_PLUGINS_DIR, 'widget')
      writeProto(join(protoDir, 'bundle'), { pkgName: '@dsh-local/widget' })
      mkdirSync(join(protoDir, 'src'), { recursive: true })
      writeFileSync(join(protoDir, 'src', 'client.tsx'), 'export const Panel = () => null\n')

      const service = createToolchainService({ allowedWorkspaces: [ws1, ws2] })
      const { routes, dispose } = registerRouteMap(service)
      const vmClient = createStatefulVmClient(routes)
      const tabProps = { t: (k) => k, install() {} }

      try {
        let tree = vmClient.render('plugins.tab', tabProps)
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)

        const wsSelect = findNodeByTestId(tree, 'toolchain-workspace-select')
        assert.ok(wsSelect, 'workspace selector must render')
        const wsOptions = wsSelect.children[0]
        assert.equal(wsOptions.length, 2)
        const ws2Id = wsOptions[1].props.value

        // Switch to graduate mode (initially on empty ws1)
        findNodeByTestId(tree, 'toolchain-mode-graduate').props.onClick()
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)
        assert.equal(findNodeByTestId(tree, 'toolchain-prototype-select'), null)

        // Switch workspace selector to ws2 -> auto-loads ws2 prototypes
        findNodeByTestId(tree, 'toolchain-workspace-select').props.onChange({
          target: { value: ws2Id },
        })
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)

        const protoSelect = findNodeByTestId(tree, 'toolchain-prototype-select')
        assert.ok(protoSelect, 'ws2 prototype must appear after switching workspace')
        assert.equal(protoSelect.props.value, 'widget')

        // Preview graduate plan -> shows workspace label, outer-source warning, and command
        findNodeByTestId(tree, 'toolchain-preview-graduate-btn').props.onClick()
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)

        const wsHint = findNodeByTestId(tree, 'toolchain-plan-workspace')
        assert.ok(wsHint && extractNodeText(wsHint).includes('ws-proto-home'))
        const warnBox = findNodeByTestId(tree, 'toolchain-plan-warnings')
        assert.ok(warnBox && extractNodeText(warnBox).includes('outer-workspace-source-not-copied'))
        assert.ok(findNodeByTestId(tree, 'toolchain-plan-command'))
        assert.equal(findNodeByTestId(tree, 'toolchain-plan-conflicts'), null)

        // Create conflicting destination folder in ws2 -> conflict box shown, command hidden!
        const conflictDir = join(ws2, 'dsh-my-plugin')
        mkdirSync(conflictDir, { recursive: true })
        writeFileSync(join(conflictDir, 'package.json'), '{"name":"existing"}')

        findNodeByTestId(tree, 'toolchain-preview-graduate-btn').props.onClick()
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)

        assert.ok(findNodeByTestId(tree, 'toolchain-plan-conflicts'))
        assert.equal(
          findNodeByTestId(tree, 'toolchain-plan-command'),
          null,
          'conflicted plan must NOT show runnable command',
        )
      } finally {
        vmClient.resetHooks()
        dispose()
      }
    })
  })
})

describe('P2-2 & P2-4: empty dump-config/diagnose handling, --force warning, --workspace in plan tool, catalog count', () => {
  it('surfaces silent-exit hint in runDiagnose, fails V2 runtime on empty exit-0 dump, and checks P2-4 contracts', async () => {
    await withTempDir('tc-p22-p24-', async (root) => {
      const silentDsh = writeFakeCli(root, 'dsh-silent', 'process.exit(0)\n')

      // 1. runDiagnose surfaces dshVersionHint (both profile and non-profile dirs)
      const profDir = join(root, 'fake-profile')
      mkdirSync(profDir, { recursive: true })
      writeFileSync(
        join(profDir, 'package.json'),
        JSON.stringify({ name: 'test-prof', dsh: { profile: { bundles: [] } } }),
      )
      writeFileSync(join(profDir, 'cordis.patch.yml'), '[]\n')
      const diag = await runDiagnose({ profileDir: profDir, dshCli: silentDsh })
      assert.ok(diag.notes.some((n) => n.includes('import.meta.main')))
      assert.ok(diag.checks.some((c) => c.name === 'dsh-version' && c.status === 'warn'))

      // 2. V2 verify --load with silent exit-0 --dump-config MUST mark runtime failed (never passed)
      const proj = join(root, 'proj')
      applyCreate({ dir: proj, name: 'dsh-p22', template: 'host-tool' })
      const vRep = await runVerify({ dir: proj, stages: ['load'], dshCli: silentDsh })
      assert.equal(vRep.results.load.layers.runtime.status, 'failed')
      assert.equal(vRep.results.load.status, 'failed')
      assert.match(vRep.results.load.layers.runtime.detail, /import\.meta\.main/)

      // 3. P2-4: --force warning + safe quoting + list_prototypes --workspace + catalog 7 tools
      const ws = join(root, 'ws-other')
      writeProto(join(ws, CREATED_PLUGINS_DIR, 'my proto', 'bundle'), {
        pkgName: '@dsh-local/my-proto',
      })
      const forcedPlan = planGraduate({
        workspaceDir: ws,
        prototypeId: 'my proto',
        targetDir: join(root, 'out-force'),
        name: 'dsh-forced',
        force: true,
      })
      assert.ok(forcedPlan.warnings.some((w) => w.code === 'force-overwrite-enabled'))
      assert.match(forcedPlan.recommendedCommand, /--force$/)
      assert.ok(forcedPlan.recommendedCommand.includes('"my proto"'))

      const tools = createToolchainTools({})
      const planTool = tools.find((t) => t.name === 'dsh_toolchain_project_plan')
      const listRes = await planTool.execute({ action: 'list_prototypes', dir: ws })
      assert.ok(listRes.recommendedCommand.includes(`--workspace ${JSON.stringify(ws)}`))
      assert.match(formatTiersSummary(), /7 read-only/)
    })
  })
})
