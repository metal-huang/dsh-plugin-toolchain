import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  CONNECTION_ROUTES,
  CREATED_PLUGINS_DIR,
  applyCreate,
  applyGraduate,
  createToolchainService,
  planCreate,
  planGraduate,
  planVerification,
  runVerify,
} from '../src/index.mjs'
import { redactHostPaths } from '../src/adapters/connection.mjs'
import { formatShellArg } from '../src/project/plan.mjs'
import {
  findNodeByTestId,
  flushMicrotasks,
  mountPluginsTab,
  registerRouteMap,
  withTempDir,
  writeStubDshCli,
} from './_helpers.mjs'

function writeSimpleBundle(dir, pkgObj, patchText, extraFiles = {}) {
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

describe('R3 P1/#3: official generated-bundle per-row entry validation & unified patch path', () => {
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

describe('R3 P1/#4: fail-closed byte-preserving YAML migration & lexical __ModuleLoader__.load checks', () => {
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

describe('R3 P1/#6, P1/#12 & internal interface boundary', () => {
  it('redacts absolute main & parens paths, isolates EACCES & error catch, and quotes all commands', async () => {
    await withTempDir('tc-r3-p16-', async (root) => {
      // 1. P1/#6: Absolute main in prototype leaks ZERO host path in UI project-plan
      const ws = join(root, 'ws')
      writeSimpleBundle(
        join(ws, CREATED_PLUGINS_DIR, 'abs-main', 'bundle'),
        {
          name: '@dsh-local/absm',
          version: '0.1.0',
          main: '/Users/secret/private/index.js',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        },
        "- insert:\n    - id: '@dsh-local/absm:main'\n      name: '@dsh-local/absm'\n",
      )
      const svc = createToolchainService({ allowedWorkspaces: [ws] })
      assert.equal(
        svc.getKnownWorkspaceRoots,
        undefined,
        'getKnownWorkspaceRoots must stay internal',
      )
      const ov = svc.getOverview()
      const uiPlan = svc.planProject({
        action: 'graduate',
        workspaceId: ov.workspaces[0].workspaceId,
        prototypeId: 'abs-main',
        name: 'dsh-absm',
      })
      assert.equal(uiPlan.ok, false)
      assert.equal(JSON.stringify(uiPlan).includes('/Users/secret/private'), false)

      // 2. P1/#6: Parentheses in Windows/POSIX paths fully redacted without leftover suffix
      const winParen = redactHostPaths('Read failed: C:\\Users\\Jane (Work)\\repo\\x.js: EACCES')
      const winProg = redactHostPaths('Missing C:\\Program Files (x86)\\My App\\bin\\dsh.cmd (bad)')
      const posixParen = redactHostPaths('Error in /Users/Jane (Work)/repo/x.js (bad)')
      assert.equal(winParen.includes('Jane'), false, winParen)
      assert.equal(winParen.includes('repo'), false, winParen)
      assert.equal(winProg.includes('Program Files'), false, winProg)
      assert.equal(winProg.includes('dsh.cmd'), false, winProg)
      assert.equal(posixParen.includes('Jane'), false, posixParen)
      assert.equal(posixParen.includes('repo'), false, posixParen)

      // 3. P1/#6: EACCES workspace isolated + connection catch does not re-throw when getter throws
      let shouldThrowGetter = false
      const flakySvc = createToolchainService({
        allowedWorkspaces: [ws],
        getAuthorizedWorkspaces() {
          if (shouldThrowGetter) throw new Error('getter exploded during error handling')
          return [ws]
        },
      })
      const { routes, dispose } = registerRouteMap(flakySvc)
      try {
        if (process.platform !== 'win32') {
          const lockedDir = join(root, 'locked-ws')
          mkdirSync(lockedDir, { recursive: true })
          chmodSync(lockedDir, 0o000)
          try {
            const lockedSvc = createToolchainService({ allowedWorkspaces: [lockedDir, ws] })
            assert.ok(lockedSvc.getOverview().workspaces.length >= 1)
          } finally {
            chmodSync(lockedDir, 0o755)
          }
        }
        flakySvc.getOverview()
        shouldThrowGetter = true
        const errRes = await routes.get(CONNECTION_ROUTES.projectPlan).fetch(
          new Request(`http://127.0.0.1${CONNECTION_ROUTES.projectPlan}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'create', workspaceId: 'ws_unknown' }),
          }),
        )
        assert.equal(errRes.status, 400)
      } finally {
        dispose()
      }

      // 4. P1/#12: Spaced packages/My Plugin verify commands, verify/plan, nextSteps cd, and win32 @ quoting
      const spacedPkgDir = join(ws, 'packages', 'My Plugin')
      applyCreate({ dir: spacedPkgDir, name: 'dsh-spaced-pkg', template: 'host-tool' })
      const ov2 = svc.getOverview()
      const spacedProj = ov2.projects.find((p) => p.label === 'packages/My Plugin')
      assert.ok(spacedProj)
      const vUi = svc.planVerification({ projectId: spacedProj.projectId })
      assert.ok(vUi.recommendedCommands.unitAndLoad.includes(formatShellArg('packages/My Plugin')))
      const vRaw = planVerification({ dir: spacedPkgDir })
      assert.ok(Array.isArray(vRaw.recommendedArgv.unitAndLoad))
      assert.ok(vRaw.recommendedCommands.unitAndLoad.includes(formatShellArg(spacedPkgDir)))
      const createSpaced = planCreate({ dir: join(root, 'My New Plugin'), name: 'dsh-spaced-new' })
      assert.equal(createSpaced.nextSteps[0], `cd ${formatShellArg(join(root, 'My New Plugin'))}`)
      assert.equal(formatShellArg('@demo', 'win32'), "'@demo'")
      assert.equal(formatShellArg('@scope/pkg', 'win32'), "'@scope/pkg'")
    })
  })
})

describe('R3 P2/#5, P2/#7 & pre-write target type checks', () => {
  it('P2/#5 & pre-write target type checks: raw tool name/non-plain params and dir/file parent blocks', async () => {
    await withTempDir('tc-r3-p25-precheck-', async (root) => {
      // 5. P2/#5: Raw tool name whitespace warning + non-plain parameters object accepted with warning
      const stubDsh = writeStubDshCli(root, 'dsh-r3-p25', {
        version: '0.4.0-rc.1',
        dumpStdout: '- id: dsh-p25:main\n  name: dsh-p25',
      })
      const p25Dir = join(root, 'p25-proj')
      applyCreate({ dir: p25Dir, name: 'dsh-p25', template: 'host-tool' })
      writeFileSync(
        join(p25Dir, 'index.js'),
        [
          'export function apply(ctx) {',
          "  const out = { schema: { type: 'object', properties: {} }, render: () => [] }",
          "  const nonPlainParams = Object.defineProperty({ type: 'object', properties: {} }, 'meta', { value: 1, enumerable: false })",
          "  ctx.tools?.register({ name: ' my_tool ', description: 'ok', parameters: nonPlainParams, output: out, async execute() { return {} } })",
          "  ctx.tools?.register({ name: 'my_tool', description: 'ok', parameters: { type: 'object', properties: {} }, output: out, async execute() { return {} } })",
          '}',
          '',
        ].join('\n'),
      )
      const p25Rep = await runVerify({ dir: p25Dir, stages: ['load'], dshCli: stubDsh })
      assert.equal(p25Rep.ok, true)
      assert.ok(
        p25Rep.results.load.layers.plugin.warnings.some((w) => w.code === 'whitespace-tool-name'),
      )

      // 6. P2 pre-write type conflicts: existing directory at index.js & regular file at parent `src`
      const dirBlockDest = join(root, 'dir-at-index')
      mkdirSync(join(dirBlockDest, 'index.js'), { recursive: true })
      const dirPlan = planCreate({ dir: dirBlockDest, name: 'dsh-dir-block', force: true })
      assert.equal(dirPlan.ok, false)
      assert.ok(dirPlan.conflicts.some((c) => c.path === 'index.js' && c.fatal === true))
      assert.throws(() => applyCreate({ dir: dirBlockDest, name: 'dsh-dir-block', force: true }))
      assert.equal(
        existsSync(join(dirBlockDest, 'package.json')),
        false,
        'must write zero files on precheck fail',
      )

      const fileParentDest = join(root, 'file-at-src')
      mkdirSync(fileParentDest, { recursive: true })
      writeFileSync(join(fileParentDest, 'src'), 'not-a-directory\n')
      const parentPlan = planCreate({ dir: fileParentDest, name: 'dsh-parent-block', force: true })
      assert.equal(parentPlan.ok, false)
      assert.ok(parentPlan.conflicts.some((c) => c.path.startsWith('src/') && c.fatal === true))
      assert.throws(() =>
        applyCreate({ dir: fileParentDest, name: 'dsh-parent-block', force: true }),
      )
      assert.equal(
        existsSync(join(fileParentDest, 'package.json')),
        false,
        'zero partial writes on parent conflict',
      )
    })
  })

  it('P2/#7: keeps selectedProj empty when ws1 has no projects and discards late same-workspace project inspect', async () => {
    await withTempDir('tc-r3-p27-', async (root) => {
      const wsEmpty = join(root, 'ws-a-empty')
      const wsTwoProjs = join(root, 'ws-b-two')
      mkdirSync(wsEmpty, { recursive: true })
      applyCreate({
        dir: join(wsTwoProjs, 'packages', 'proj-a'),
        name: 'dsh-proj-a',
        template: 'host-tool',
      })
      applyCreate({
        dir: join(wsTwoProjs, 'packages', 'proj-b'),
        name: 'dsh-proj-b',
        template: 'host-tool',
      })

      const svc = createToolchainService({ allowedWorkspaces: [wsEmpty, wsTwoProjs] })
      const { routes, dispose } = registerRouteMap(svc)
      const ov = svc.getOverview()
      const projA = ov.projects.find((p) => p.name === 'dsh-proj-a')
      const projB = ov.projects.find((p) => p.name === 'dsh-proj-b')
      const wsBId = ov.workspaces[1].workspaceId

      // Delay inspectProject for projA so switching to projB triggers an out-of-order late arrival
      const origInspect = routes.get(CONNECTION_ROUTES.inspectProject)
      let releaseProjA = null
      routes.set(CONNECTION_ROUTES.inspectProject, {
        ...origInspect,
        async fetch(req) {
          const text = await req.text()
          const parsed = JSON.parse(text)
          if (parsed.projectId === projA.projectId) {
            await new Promise((r) => {
              releaseProjA = r
            })
          }
          return origInspect.fetch(
            new Request(req.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: text,
            }),
          )
        },
      })

      const { vmClient, tabProps, tree: initTree } = await mountPluginsTab(routes)
      try {
        let tree = initTree
        // 1. ws1 is empty -> selectedProj MUST stay '' (no cross-workspace fallback to ws2!)
        assert.equal(findNodeByTestId(tree, 'toolchain-project-select').props.value, '')
        assert.equal(findNodeByTestId(tree, 'toolchain-inspect-project-btn').props.disabled, true)

        // 2. Switch to ws2 -> projA selected -> trigger slow inspect(projA), then switch dropdown to projB
        findNodeByTestId(tree, 'toolchain-workspace-select').props.onChange({
          target: { value: wsBId },
        })
        tree = vmClient.render('plugins.tab', tabProps)
        assert.equal(
          findNodeByTestId(tree, 'toolchain-project-select').props.value,
          projA.projectId,
        )
        findNodeByTestId(tree, 'toolchain-inspect-project-btn').props.onClick()
        await flushMicrotasks()

        // Switch project dropdown in SAME workspace to projB -> invalidates projA's in-flight inspect
        findNodeByTestId(tree, 'toolchain-project-select').props.onChange({
          target: { value: projB.projectId },
        })
        tree = vmClient.render('plugins.tab', tabProps)
        assert.equal(
          findNodeByTestId(tree, 'toolchain-project-select').props.value,
          projB.projectId,
        )

        // Release late projA response -> MUST be discarded (no proj-a report rendered!)
        assert.ok(releaseProjA)
        releaseProjA()
        await flushMicrotasks()
        tree = vmClient.render('plugins.tab', tabProps)
        assert.equal(JSON.stringify(tree).includes('dsh-proj-a@'), false)
      } finally {
        vmClient.resetHooks()
        dispose()
      }
    })
  })
})
