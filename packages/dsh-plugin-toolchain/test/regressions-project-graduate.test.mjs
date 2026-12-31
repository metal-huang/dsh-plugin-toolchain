// Project graduation & prototype safety regression suite:
// destination disjointness, containment, bundle layout/entry validation,
// YAML/JSON/flow cordis.patch.yml migration, and __ModuleLoader__.load migration.
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  CREATED_PLUGINS_DIR,
  applyCreate,
  applyGraduate,
  applyProjectPlan,
  createToolchainService,
  listCreatedPrototypes,
  planGraduate,
} from '../src/index.mjs'
import {
  isCaseInsensitivePlatform,
  isSameOrSubpath,
  normalizePathForCompare,
} from '../src/project/plan.mjs'
import {
  DIR_LINK_TYPE,
  hashTree,
  makeDanglingDirLink,
  seedBundle,
  tryFileSymlink,
  withTempDir,
  writeProto,
  writeSimpleBundle,
} from './_helpers.mjs'

describe('Graduate destination overlap, alias, subpath, and dangling-link guards', () => {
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

describe('Graduate ancestor overlap, ..draft segment boundary, hardlink block & post-plan recheck', () => {
  it('blocks ancestor dest, handles ..draft safely, blocks hardlinks even with --force, and rechecks before write', async () => {
    await withTempDir('tc-r2-p01-', (root) => {
      const ws = join(root, 'ws')
      const createdRoot = join(ws, CREATED_PLUGINS_DIR)
      const protoDir = join(createdRoot, 'demo')
      const bundleDir = join(protoDir, 'bundle')
      seedBundle(bundleDir, { name: '@dsh-local/demo' })
      mkdirSync(join(protoDir, '..draft'), { recursive: true })
      writeFileSync(join(protoDir, '..draft', 'keep.txt'), 'draft-data\n')
      const before = hashTree(protoDir)

      // 1. Exact ..draft path boundary semantics
      assert.equal(isSameOrSubpath('/a/proto', '/a/proto/..draft', 'linux'), true)
      assert.equal(isSameOrSubpath('/a/proto', '/a/..draft', 'linux'), false)
      assert.equal(isSameOrSubpath('C:\\a\\proto', 'C:\\a\\proto\\..draft', 'win32'), true)
      assert.equal(isSameOrSubpath('C:\\a\\proto', 'C:\\a\\..draft', 'win32'), false)

      // 2. Destination is ancestor of source (.dsh-created-plugins or ws) OR ..draft inside proto
      for (const targetDir of [createdRoot, ws, join(protoDir, '..draft')]) {
        for (const force of [false, true]) {
          assert.throws(
            () =>
              applyGraduate({
                workspaceDir: ws,
                prototypeId: 'demo',
                targetDir,
                name: 'dsh-demo',
                force,
              }),
            /disjoint|enclose|nest inside/i,
          )
        }
      }

      // 3. Hard-linked destination file -> fatal conflict & blocked even with --force
      const hlDest = join(root, 'hardlink-dest')
      mkdirSync(hlDest, { recursive: true })
      linkSync(join(bundleDir, 'index.js'), join(hlDest, 'index.js'))
      const hlPlan = planGraduate({
        workspaceDir: ws,
        prototypeId: 'demo',
        targetDir: hlDest,
        name: 'dsh-demo',
        force: true,
      })
      assert.equal(hlPlan.ok, false)
      assert.ok(hlPlan.conflicts.some((c) => c.path === 'index.js' && c.fatal === true))
      assert.throws(
        () =>
          applyGraduate({
            workspaceDir: ws,
            prototypeId: 'demo',
            targetDir: hlDest,
            name: 'dsh-demo',
            force: true,
          }),
        /hard-linked|blocking conflict/i,
      )

      // 4. Post-plan mutation: hardlink planted AFTER planGraduate -> applyProjectPlan rejects before writing
      const lateDest = join(root, 'late-dest')
      const latePlan = planGraduate({
        workspaceDir: ws,
        prototypeId: 'demo',
        targetDir: lateDest,
        name: 'dsh-demo',
        force: true,
      })
      assert.equal(latePlan.ok, true)
      mkdirSync(lateDest, { recursive: true })
      linkSync(join(bundleDir, 'index.js'), join(lateDest, 'index.js'))
      assert.throws(() => applyProjectPlan(latePlan, { force: true }), /hard-linked/i)
      assert.deepEqual(hashTree(protoDir), before, 'original prototype bytes must stay untouched')
    })
  })
})

describe('Prototype containment, broken bundle refusal, symlink handling, and packages/ guard', () => {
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

describe('Symlink secret exclusion, broken-bundle short-circuit & missing required files', () => {
  it('excludes symlinks hitting .env/.git, short-circuits broken-bundle, and blocks missing cordis.patch.yml/client', async () => {
    await withTempDir('tc-r2-p13-', (root) => {
      const ws = join(root, 'ws')
      const base = join(ws, CREATED_PLUGINS_DIR)

      // 1. Symlink secret exclusion (both target & link name)
      const secBundle = join(base, 'sec-links', 'bundle')
      seedBundle(secBundle, { name: '@dsh-local/sec' })
      writeFileSync(join(secBundle, '.env'), 'SECRET=1\n')
      writeFileSync(join(secBundle, 'safe.txt'), 'ok\n')
      mkdirSync(join(secBundle, '.git'), { recursive: true })
      writeFileSync(join(secBundle, '.git', 'config'), '[core]\n')
      const madeLinks =
        tryFileSymlink('.env', join(secBundle, 'settings.txt')) &&
        tryFileSymlink('safe.txt', join(secBundle, '.env.alias')) &&
        tryFileSymlink('.git/config', join(secBundle, 'git-leak.txt'))
      if (madeLinks) {
        const plan = planGraduate({
          workspaceDir: ws,
          prototypeId: 'sec-links',
          targetDir: join(root, 'out-sec'),
          name: 'dsh-sec',
        })
        const paths = new Set(plan.files.map((f) => f.path))
        assert.equal(paths.has('settings.txt'), false, 'link -> .env must be excluded')
        assert.equal(paths.has('.env.alias'), false, '.env.* link must be excluded')
        assert.equal(paths.has('git-leak.txt'), false, 'link -> .git/* must be excluded')
      }

      // 2. broken-bundle short-circuits without probing target contents
      const extDir = join(root, 'ext-target')
      seedBundle(extDir, { name: '@dsh-local/ext' })
      const brokenProto = join(base, 'broken-sc')
      mkdirSync(brokenProto, { recursive: true })
      symlinkSync(extDir, join(brokenProto, 'bundle'), DIR_LINK_TYPE)
      const listed = listCreatedPrototypes({ workspaceDir: ws }).prototypes.find(
        (p) => p.id === 'broken-sc',
      )
      assert.equal(listed.deliveryLayout, 'broken-bundle')
      assert.equal(listed.valid, false)
      assert.equal(listed.hasPatch, false)
      assert.equal(listed.hasHostEntry, false)
      assert.equal(listed.packageName, null)

      // 3. Missing cordis.patch.yml throws; missing declared client entry blocks with fatal conflict
      seedBundle(join(base, 'no-patch', 'bundle'), { name: '@dsh-local/np', patch: null })
      assert.throws(
        () =>
          planGraduate({
            workspaceDir: ws,
            prototypeId: 'no-patch',
            targetDir: join(root, 'out-np'),
            name: 'dsh-np',
          }),
        /cordis\.patch\.yml is missing/i,
      )
      seedBundle(join(base, 'no-client', 'bundle'), {
        name: '@dsh-local/nc',
        extraPkg: {
          exports: { '.': './index.js', './client': './dist/missing.js' },
          dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
        },
      })
      const ncPlan = planGraduate({
        workspaceDir: ws,
        prototypeId: 'no-client',
        targetDir: join(root, 'out-nc'),
        name: 'dsh-nc',
      })
      assert.equal(ncPlan.ok, false)
      assert.ok(ncPlan.conflicts.some((c) => c.fatal === true && /client/i.test(c.reason)))
    })
  })
})

describe('Official generated-bundle per-row entry validation & unified patch path', () => {
  it('blocks missing default index.js, missing subpath export, .ts main, missing ./client export, and aligns custom root patch', async () => {
    await withTempDir('tc-r3-p13-', (root) => {
      const ws = join(root, 'ws')
      const base = join(ws, CREATED_PLUGINS_DIR)

      // 1. No exports/main and missing index.js -> fatal conflict
      writeSimpleBundle(
        join(base, 'no-index', 'bundle'),
        {
          name: '@dsh-local/ni',
          version: '0.1.0',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        },
        "- insert:\n    - id: '@dsh-local/ni:main'\n      name: '@dsh-local/ni'\n",
      )
      const p1 = planGraduate({
        workspaceDir: ws,
        prototypeId: 'no-index',
        targetDir: join(root, 'out-1'),
        name: 'dsh-ni',
      })
      assert.equal(p1.ok, false)
      assert.ok(p1.conflicts.some((c) => c.fatal === true && c.path === 'index.js'))

      // 2. insert.name = @dsh-local/sub/host but ./host missing in exports -> fatal conflict
      writeSimpleBundle(
        join(base, 'miss-sub', 'bundle'),
        {
          name: '@dsh-local/sub',
          version: '0.1.0',
          exports: { '.': './index.js' },
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        },
        "- insert:\n    - id: '@dsh-local/sub:host'\n      name: '@dsh-local/sub/host'\n",
        { 'index.js': 'export function apply() {}\n' },
      )
      const p2 = planGraduate({
        workspaceDir: ws,
        prototypeId: 'miss-sub',
        targetDir: join(root, 'out-2'),
        name: 'dsh-sub',
      })
      assert.equal(p2.ok, false)
      assert.ok(p2.conflicts.some((c) => c.fatal === true && /host/.test(c.path)))

      // 3. main points to existing unbuilt .ts file -> fatal conflict
      writeSimpleBundle(
        join(base, 'ts-main', 'bundle'),
        {
          name: '@dsh-local/tsm',
          version: '0.1.0',
          main: './index.ts',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        },
        "- insert:\n    - id: '@dsh-local/tsm:main'\n      name: '@dsh-local/tsm'\n",
        { 'index.ts': 'export function apply() {}\n' },
      )
      const p3 = planGraduate({
        workspaceDir: ws,
        prototypeId: 'ts-main',
        targetDir: join(root, 'out-3'),
        name: 'dsh-tsm',
      })
      assert.equal(p3.ok, false)
      assert.ok(p3.conflicts.some((c) => c.fatal === true && /JavaScript/.test(c.reason)))

      // 4. 0.4.0 bundle declares dsh.client with client.js on disk but NO exports["./client"] -> fatal conflict
      writeSimpleBundle(
        join(base, 'no-client-exp', 'bundle'),
        {
          name: '@dsh-local/nce',
          version: '0.1.0',
          exports: { '.': './index.js' },
          dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
        },
        "- insert:\n    - id: '@dsh-local/nce:main'\n      name: '@dsh-local/nce'\n",
        { 'index.js': 'export function apply() {}\n', 'client.js': '// client\n' },
      )
      const p4 = planGraduate({
        workspaceDir: ws,
        prototypeId: 'no-client-exp',
        targetDir: join(root, 'out-4'),
        name: 'dsh-nce',
      })
      assert.equal(p4.ok, false)
      assert.ok(p4.conflicts.some((c) => c.fatal === true && /client/.test(c.path)))

      // 5. Legacy root layout with custom dsh.bundle.patch migrates that exact patch file
      writeSimpleBundle(
        join(base, 'custom-patch'),
        {
          name: '@dsh-local/cp',
          version: '0.1.0',
          exports: { '.': './index.js' },
          dsh: { bundle: { patch: './custom.patch.yml' } },
        },
        "- insert:\n    - id: '@dsh-local/cp:main'\n      name: '@dsh-local/cp'\n",
        { 'index.js': 'export function apply() {}\n' },
      )
      const outCp = join(root, 'out-cp')
      const resCp = applyGraduate({
        workspaceDir: ws,
        prototypeId: 'custom-patch',
        targetDir: outCp,
        name: 'dsh-cp-out',
      })
      assert.equal(resCp.ok, true)
      const migratedCp = readFileSync(join(outCp, 'custom.patch.yml'), 'utf8')
      assert.match(migratedCp, /name:\s*'dsh-cp-out'/)
    })
  })
})

describe('JSON/flow cordis.patch.yml migration, exports["./client"] resolution, and unmigrated block', () => {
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

describe('YAML AST multi-row/flow patch migration & unbounded __ModuleLoader__.load scanner', () => {
  it('migrates quoted keys, top-level flow YAML, >150-char loader calls, and blocks unmigrated client/patch', async () => {
    await withTempDir('tc-r2-p14-', (root) => {
      const ws = join(root, 'ws')
      const base = join(ws, CREATED_PLUGINS_DIR)

      // 1. Multi-row block YAML mixing unquoted `name:` and quoted `"name":` + >150-char client load()
      const longComment = '/* ' + 'x'.repeat(180) + ' */'
      const multiDir = join(base, 'multi-row', 'bundle')
      seedBundle(multiDir, {
        name: '@dsh-local/multi',
        extraPkg: {
          exports: { '.': './index.js', './sub': './sub.js', './client': './client.js' },
          dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
        },
        patch: [
          '- insert:',
          "    - id: '@dsh-local/multi:a'",
          "      name: '@dsh-local/multi'",
          '    - "id": "@dsh-local/multi:b"',
          '      "name": "@dsh-local/multi/sub"',
          '      config:',
          '        name: "@dsh-local/multi"',
          '',
        ].join('\n'),
        clientJs: `window.__ModuleLoader__.load({\n  ${longComment}\n  factory() { return {} },\n  id: '@dsh-local/multi'\n})\n`,
      })
      writeFileSync(join(multiDir, 'sub.js'), 'export function apply() {}\n')
      const outMulti = join(root, 'out-multi')
      const multiRes = applyGraduate({
        workspaceDir: ws,
        prototypeId: 'multi-row',
        targetDir: outMulti,
        name: 'dsh-multi-grad',
      })
      assert.equal(multiRes.ok, true)
      const patchOut = readFileSync(join(outMulti, 'cordis.patch.yml'), 'utf8')
      assert.match(patchOut, /name:\s*'dsh-multi-grad'/)
      assert.match(patchOut, /"name":\s*"dsh-multi-grad\/sub"/)
      assert.match(patchOut, /config:\n\s+name:\s*"@dsh-local\/multi"/)
      assert.match(readFileSync(join(outMulti, 'client.js'), 'utf8'), /id:\s*'dsh-multi-grad'/)

      // 2. Top-level full flow YAML array `[{insert: [{id: '...', name: '...'}]}]`
      seedBundle(join(base, 'top-flow', 'bundle'), {
        name: '@dsh-local/flow',
        patch: "[{insert: [{id: '@dsh-local/flow:a', name: '@dsh-local/flow'}]}]\n",
      })
      const outFlow = join(root, 'out-flow')
      applyGraduate({
        workspaceDir: ws,
        prototypeId: 'top-flow',
        targetDir: outFlow,
        name: 'dsh-flow-ok',
      })
      const flowOutText = readFileSync(join(outFlow, 'cordis.patch.yml'), 'utf8')
      assert.match(flowOutText, /id:\s*'dsh-flow-ok:a'/)
      assert.match(flowOutText, /name:\s*'dsh-flow-ok'/)

      // 3. Unmigratable dynamic template-literal loader id -> fatal conflict
      seedBundle(join(base, 'bad-client', 'bundle'), {
        name: '@dsh-local/badc',
        clientJs:
          'window.__ModuleLoader__.load({ id: `@dsh-local/badc`, factory() { return {} } })\n',
      })
      const badClientPlan = planGraduate({
        workspaceDir: ws,
        prototypeId: 'bad-client',
        targetDir: join(root, 'out-badc'),
        name: 'dsh-badc-grad',
      })
      assert.equal(badClientPlan.ok, false)
      assert.ok(badClientPlan.conflicts.some((c) => c.path === 'client.js' && c.fatal === true))
    })
  })
})

describe('Fail-closed byte-preserving YAML migration & lexical __ModuleLoader__.load checks', () => {
  it('handles mixed block/flow ops, preserves YAML config scalars, blocks folded scalars/shorthand id, and ignores comments', async () => {
    await withTempDir('tc-r3-p14-', (root) => {
      const ws = join(root, 'ws')
      const base = join(ws, CREATED_PLUGINS_DIR)

      // 1. Mixed block `- insert:` + inline `- {insert: [...]}` + YAML native config `{enabled: True, limit: 0x10}`
      writeSimpleBundle(
        join(base, 'mixed-yaml', 'bundle'),
        {
          name: '@dsh-local/demo',
          version: '0.1.0',
          exports: { '.': './index.js', './client': './client.js' },
          dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
        },
        [
          '- insert:',
          "    - id: '@dsh-local/demo:one'",
          "      name: '@dsh-local/demo'",
          '- {insert: [{id: "@dsh-local/demo:two", name: "@dsh-local/demo", config: {enabled: True, limit: 0x10}}]}',
          '',
        ].join('\n'),
        {
          'index.js': 'export function apply() {}\n',
          // Comment contains fake load() call -> MUST NOT be modified or cause false conflict
          'client.js':
            '// window.__ModuleLoader__.load({ id: "@dsh-local/demo" })\nexport const ok = true\n',
        },
      )
      const outMixed = join(root, 'out-mixed')
      const mixedRes = applyGraduate({
        workspaceDir: ws,
        prototypeId: 'mixed-yaml',
        targetDir: outMixed,
        name: 'dsh-demo-out',
      })
      assert.equal(mixedRes.ok, true)
      const mixedPatch = readFileSync(join(outMixed, 'cordis.patch.yml'), 'utf8')
      assert.match(mixedPatch, /id:\s*'dsh-demo-out:one'/)
      assert.match(mixedPatch, /id:\s*"dsh-demo-out:two"/)
      assert.match(mixedPatch, /name:\s*"dsh-demo-out"/)
      assert.ok(
        mixedPatch.includes('config: {enabled: True, limit: 0x10}'),
        `YAML config scalars must stay byte-exact, got:\n${mixedPatch}`,
      )
      const commentClient = readFileSync(join(outMixed, 'client.js'), 'utf8')
      assert.ok(
        commentClient.includes('// window.__ModuleLoader__.load({ id: "@dsh-local/demo" })'),
      )

      // 2. Folded block scalar `name: >-` -> fail-closed fatal conflict
      writeSimpleBundle(
        join(base, 'folded-scalar', 'bundle'),
        {
          name: '@dsh-local/fold',
          version: '0.1.0',
          exports: { '.': './index.js' },
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        },
        "- insert:\n    - id: '@dsh-local/fold:main'\n      name: >-\n        @dsh-local/fold\n",
        { 'index.js': 'export function apply() {}\n' },
      )
      const foldedPlan = planGraduate({
        workspaceDir: ws,
        prototypeId: 'folded-scalar',
        targetDir: join(root, 'out-fold'),
        name: 'dsh-fold-out',
      })
      assert.equal(foldedPlan.ok, false)
      assert.ok(foldedPlan.conflicts.some((c) => c.path === 'cordis.patch.yml' && c.fatal === true))

      // 3. Shorthand `{ id, apply(){} }` in client.js -> blocked with fatal conflict
      writeSimpleBundle(
        join(base, 'shorthand-id', 'bundle'),
        {
          name: '@dsh-local/sh',
          version: '0.1.0',
          exports: { '.': './index.js', './client': './client.js' },
          dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
        },
        "- insert:\n    - id: '@dsh-local/sh:main'\n      name: '@dsh-local/sh'\n",
        {
          'index.js': 'export function apply() {}\n',
          'client.js': 'const id="@dsh-local/sh"; window.__ModuleLoader__.load({id,apply(){}})\n',
        },
      )
      const shPlan = planGraduate({
        workspaceDir: ws,
        prototypeId: 'shorthand-id',
        targetDir: join(root, 'out-sh'),
        name: 'dsh-sh-out',
      })
      assert.equal(shPlan.ok, false)
      assert.ok(
        shPlan.conflicts.some(
          (c) =>
            c.path === 'client.js' &&
            c.fatal === true &&
            c.reason.includes('client-module-loader-not-migrated'),
        ),
      )
    })
  })
})
