import assert from 'node:assert/strict'
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  CONNECTION_ROUTES,
  CREATED_PLUGINS_DIR,
  applyCreate,
  applyGraduate,
  applyProjectPlan,
  createToolchainService,
  listCreatedPrototypes,
  planCreate,
  planGraduate,
  resolveTargetDir,
  runDiagnose,
  runVerify,
} from '../src/index.mjs'
import { redactHostPaths } from '../src/adapters/connection.mjs'
import { formatShellArg, formatShellCommand, isSameOrSubpath } from '../src/project/plan.mjs'
import {
  findNodeByTestId,
  flushMicrotasks,
  hashTree,
  mountPluginsTab,
  registerRouteMap,
  seedFakeProfile,
  tryFileSymlink,
  withTempDir,
  writeFakeCli,
  writeStubDshCli,
} from './_helpers.mjs'

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

function seedBundle(pkgDir, { name = '@dsh-local/r2', patch, extraPkg = {}, clientJs } = {}) {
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

describe('R2 P0/#1: ancestor overlap, ..draft segment boundary, hardlink block & post-plan recheck', () => {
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

describe('R2 P1/#3: symlink secret exclusion, broken-bundle short-circuit & missing required files', () => {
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

describe('R2 P1/#4: YAML AST multi-row/flow patch migration & unbounded __ModuleLoader__.load scanner', () => {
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

describe('R2 P1/#5: V2 tool contract 1:1 alignment with DSH 0.4.0-rc.1', () => {
  it('accepts parameters:{} and minLength (warning only) while rejecting invalid output.schema values', async () => {
    await withTempDir('tc-r2-p15-', async (root) => {
      const stubDsh = writeStubDshCli(root, 'dsh-r2-p15', {
        version: '0.4.0-rc.1',
        dumpStdout: '- id: dsh-r2-p15:main\n  name: dsh-r2-p15',
      })
      const proj = join(root, 'proj')
      applyCreate({ dir: proj, name: 'dsh-r2-p15', template: 'host-tool' })
      const runWithIndex = async (src) => {
        writeFileSync(join(proj, 'index.js'), src)
        return runVerify({ dir: proj, stages: ['load'], dshCli: stubDsh })
      }

      // 1. Positive: parameters:{} and minLength both register cleanly (with non-blocking warning)
      const okRep = await runWithIndex(
        [
          'export function apply(ctx) {',
          "  const out = { schema: { type: 'object', properties: {} }, render: () => [] }",
          "  ctx.tools?.register({ name: 'open_params', description: 'ok', parameters: {}, output: out, async execute() { return {} } })",
          "  ctx.tools?.register({ name: 'min_len_params', description: 'ok', parameters: { type: 'object', properties: { q: { type: 'string', minLength: 1 } } }, output: out, async execute() { return {} } })",
          '}',
          '',
        ].join('\n'),
      )
      assert.equal(okRep.ok, true)
      assert.ok(
        okRep.results.load.layers.plugin.warnings.some(
          (w) => w.code === 'parameters-schema-subset',
        ),
      )

      // 2. Negative: output.schema violations matching upstream json-schema.ts + util/values
      const badOutputSchemas = [
        ['default: undefined', "{ type: 'string', default: undefined }"],
        ['examples: [NaN]', "{ type: 'number', examples: [NaN] }"],
        ['integer const: -0', "{ type: 'integer', const: -0 }"],
        ['Date object schema', 'new Date()'],
        ['sparse enum array', "{ type: 'integer', enum: [1, , 3] }"],
      ]
      for (const [label, schemaExpr] of badOutputSchemas) {
        const rep = await runWithIndex(
          `export function apply(ctx) { ctx.tools?.register({ name: 't_bad', description: 'x', parameters: { type: 'object', properties: {} }, output: { schema: ${schemaExpr}, render: () => [] }, async execute() { return {} } }) }\n`,
        )
        assert.equal(rep.results.load.status, 'failed', `output.schema (${label}) must fail V2`)
        assert.equal(rep.results.load.layers.plugin.hostActivated, false)
      }
    })
  })
})

describe('R2 P1/#6, P1/#10, P1/#12: physical ws, trailing-space POSIX, UI projection, redaction, empty dump & shell argv', () => {
  it('enforces physical ws/pkg, POSIX trailing space, UI sanitization, space-path redaction, empty dump fail & shell quoting', async () => {
    await withTempDir('tc-r2-p16-', async (root) => {
      // 1. Symlink workspace root & symlink package.json ignored
      const realWs = join(root, 'real-ws')
      const linkWs = join(root, 'link-ws')
      mkdirSync(realWs, { recursive: true })
      symlinkSync(realWs, linkWs, DIR_LINK_TYPE)
      assert.equal(
        createToolchainService({ allowedWorkspaces: [linkWs] }).getOverview().workspaces.length,
        0,
      )

      const pkgSymWs = join(root, 'pkg-sym-ws')
      mkdirSync(pkgSymWs, { recursive: true })
      writeFileSync(
        join(root, 'ext-pkg.json'),
        JSON.stringify({ name: 'dsh-sym-pkg', version: '1.0.0' }),
      )
      if (tryFileSymlink(join(root, 'ext-pkg.json'), join(pkgSymWs, 'package.json'))) {
        const ov = createToolchainService({ allowedWorkspaces: [pkgSymWs] }).getOverview()
        assert.equal(ov.projects.length, 0, 'symlink package.json must be ignored')
      }

      // 2. POSIX trailing-space directory name preserved without trimming
      assert.equal(resolveTargetDir('/tmp/ws ', { platform: 'linux' }), '/tmp/ws ')
      if (process.platform !== 'win32') {
        const spacedWs = join(root, 'ws ')
        const plainWs = join(root, 'ws')
        mkdirSync(plainWs, { recursive: true })
        seedBundle(join(spacedWs, CREATED_PLUGINS_DIR, 'trail', 'bundle'), {
          name: '@dsh-local/trail',
        })
        const listing = listCreatedPrototypes({ workspaceDir: spacedWs })
        assert.equal(listing.workspaceDir, spacedWs)
        assert.equal(listing.prototypes.length, 1)
      }

      // 3. UI planProject redacts file: dep & strictly projects init (zero raw scripts)
      const uiWs = join(root, 'ui-ws')
      mkdirSync(uiWs, { recursive: true })
      writeFileSync(
        join(uiWs, 'package.json'),
        JSON.stringify({
          name: 'dsh-ui-init',
          version: '0.1.0',
          scripts: { secretScript: 'echo TOP_SECRET_CMD' },
          devDependencies: { 'dsh-plugin-publish-check': 'file:/private/build/local' },
        }),
      )
      seedBundle(join(uiWs, CREATED_PLUGINS_DIR, 'p1', 'bundle'), {
        name: '@dsh-local/p1',
        extraPkg: { devDependencies: { 'dsh-plugin-publish-check': 'file:/private/build/local' } },
      })
      const svc = createToolchainService({ allowedWorkspaces: [uiWs] })
      const ov = svc.getOverview()
      const initPlan = svc.planProject({ action: 'init', projectId: ov.projects[0].projectId })
      assert.equal(JSON.stringify(initPlan).includes('TOP_SECRET_CMD'), false)
      assert.equal(JSON.stringify(initPlan).includes('/private/build/local'), false)
      assert.ok(Array.isArray(initPlan.recommendedArgv))
      const gradUi = svc.planProject({
        action: 'graduate',
        workspaceId: ov.workspaces[0].workspaceId,
        prototypeId: 'p1',
        name: 'dsh-p1-out',
      })
      assert.equal(JSON.stringify(gradUi).includes('/private/build/local'), false)

      // 4. Space-containing Windows & POSIX path redaction via connection.mjs
      const redactedWin = redactHostPaths(
        'Cannot open C:\\Users\\John Doe\\My Repo\\secret.json: ENOENT',
      )
      const redactedPosix = redactHostPaths('Failed at /Users/John Doe/my repo/secret.json (bad)')
      assert.equal(redactedWin.includes('John Doe'), false, redactedWin)
      assert.equal(redactedPosix.includes('John Doe'), false, redactedPosix)

      // 5. P1/#10: runDiagnose(..., { dump: true }) with silent exit-0 empty dump -> failed + not HEALTHY
      const silentDsh = writeFakeCli(root, 'dsh-silent-r2', 'process.exit(0)\n')
      const profDir = seedFakeProfile(join(root, 'prof'))
      const diag = await runDiagnose({ profileDir: profDir, dshCli: silentDsh, dump: true })
      assert.equal(diag.dumpStatus, 'failed')
      assert.equal(diag.ok, false)
      assert.ok(diag.issues.length > 0)
      assert.equal(diag.summary.includes('HEALTHY'), false)

      // 6. P1/#12: formatShellCommand (no JSON \\ doubling, safe $HOME/$(id)), --flag-id -> --source, create --force warning
      assert.equal(formatShellArg('/tmp/$HOME/$(id)', 'linux'), "'/tmp/$HOME/$(id)'")
      assert.equal(
        formatShellArg('C:\\Users\\John Doe\\repo', 'win32'),
        '"C:\\Users\\John Doe\\repo"',
      )
      assert.equal(
        formatShellCommand(['npx', 'dsh-plugin-toolchain', 'create', 'my plugin'], 'linux'),
        "npx dsh-plugin-toolchain create 'my plugin'",
      )
      seedBundle(join(uiWs, CREATED_PLUGINS_DIR, '--evil', 'bundle'), { name: '@dsh-local/evil' })
      const dashPlan = planGraduate({
        workspaceDir: uiWs,
        prototypeId: '--evil',
        targetDir: join(root, 'out-evil'),
        name: 'dsh-evil-safe',
      })
      assert.ok(dashPlan.recommendedArgv.includes('--source'))
      assert.equal(dashPlan.recommendedArgv.includes('--evil'), false)

      const forcedCreate = planCreate({
        dir: join(root, 'forced-create'),
        name: 'dsh-forced-create',
        force: true,
      })
      assert.ok(forcedCreate.warnings.some((w) => w.code === 'force-overwrite-enabled'))
      assert.ok(forcedCreate.recommendedArgv.includes('--force'))
      assert.match(forcedCreate.recommendedCommand, /--force$/)
    })
  })
})

describe('R2 P2/#7: client.js unified workspace switch, stale-response drop & empty-project reset', () => {
  it('drops stale out-of-order workspace responses and clears selectedProj & projReport when switching to an empty workspace', async () => {
    await withTempDir('tc-r2-p27-', async (root) => {
      const ws1 = join(root, 'ws-with-proj')
      const ws2 = join(root, 'ws-empty')
      applyCreate({ dir: ws1, name: 'dsh-ws1-proj', template: 'host-tool' })
      seedBundle(join(ws1, CREATED_PLUGINS_DIR, 'slow-proto', 'bundle'), {
        name: '@dsh-local/slow',
      })
      mkdirSync(ws2, { recursive: true })
      seedBundle(join(ws2, CREATED_PLUGINS_DIR, 'fast-proto', 'bundle'), {
        name: '@dsh-local/fast',
      })

      const svc = createToolchainService({ allowedWorkspaces: [ws1, ws2] })
      const { routes, dispose } = registerRouteMap(svc)
      // Wrap prototypes route so ws1 resolves slowly AFTER ws2 resolves fast (out-of-order race)
      const origProto = routes.get(CONNECTION_ROUTES.prototypes)
      let releaseSlowWs1 = null
      const ws1Id = svc.getOverview().workspaces[0].workspaceId
      const ws2Id = svc.getOverview().workspaces[1].workspaceId
      routes.set(CONNECTION_ROUTES.prototypes, {
        ...origProto,
        async fetch(req) {
          const text = await req.text()
          const parsed = JSON.parse(text)
          const res = await origProto.fetch(
            new Request(req.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: text,
            }),
          )
          if (parsed.workspaceId === ws1Id) {
            await new Promise((r) => {
              releaseSlowWs1 = r
            })
          }
          return res
        },
      })

      const { vmClient, tabProps, tree: initTree } = await mountPluginsTab(routes)
      try {
        let tree = initTree

        // Inspect project in ws1 -> projReport populated
        findNodeByTestId(tree, 'toolchain-inspect-project-btn').props.onClick()
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)
        assert.equal(
          findNodeByTestId(tree, 'toolchain-project-select').props.value.startsWith('proj_'),
          true,
        )

        // Switch to empty ws2 -> selectedProj cleared to '' and projReport cleared!
        findNodeByTestId(tree, 'toolchain-workspace-select').props.onChange({
          target: { value: ws2Id },
        })
        tree = vmClient.render('plugins.tab', tabProps)
        assert.equal(findNodeByTestId(tree, 'toolchain-project-select').props.value, '')

        // Switch back to ws1, enter graduate mode (starts slow ws1 prototypes fetch), then switch to ws2 (fast fetch)
        findNodeByTestId(tree, 'toolchain-workspace-select').props.onChange({
          target: { value: ws1Id },
        })
        tree = vmClient.render('plugins.tab', tabProps)
        findNodeByTestId(tree, 'toolchain-mode-graduate').props.onClick()
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)

        // While ws1 prototypes request is still pending, switch to ws2
        findNodeByTestId(tree, 'toolchain-workspace-select').props.onChange({
          target: { value: ws2Id },
        })
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)
        assert.equal(findNodeByTestId(tree, 'toolchain-prototype-select').props.value, 'fast-proto')

        // Now release slow ws1 response -> MUST be ignored (ws2's fast-proto must remain selected!)
        assert.ok(releaseSlowWs1, 'ws1 slow request should have been captured')
        releaseSlowWs1()
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)
        assert.equal(
          findNodeByTestId(tree, 'toolchain-prototype-select').props.value,
          'fast-proto',
          'stale ws1 prototypes response must be discarded',
        )
      } finally {
        vmClient.resetHooks()
        dispose()
      }
    })
  })
})
