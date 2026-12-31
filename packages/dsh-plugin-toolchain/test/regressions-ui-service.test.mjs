// ToolchainService, Connection routes, host-path redaction, shell quoting, and Plugins UI regression suite.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  CONNECTION_ROUTES,
  CREATED_PLUGINS_DIR,
  apply,
  applyCreate,
  createToolchainService,
  listCreatedPrototypes,
  planCreate,
  planGraduate,
  planVerification,
  resolveTargetDir,
  runDiagnose,
} from '../src/index.mjs'
import { redactHostPaths } from '../src/adapters/connection.mjs'
import { formatShellArg, formatShellCommand } from '../src/project/plan.mjs'
import {
  DIR_LINK_TYPE,
  extractNodeText,
  findNodeByTestId,
  flushMicrotasks,
  mountPluginsTab,
  postRoute,
  registerRouteMap,
  seedBundle,
  seedFakeProfile,
  tryFileSymlink,
  withTempDir,
  writeFakeCli,
  writeProto,
  writeSimpleBundle,
} from './_helpers.mjs'

describe('Workspace validation, getter isolation, targetName guard, UI whitelist & error redaction', () => {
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

describe('Multi-workspace UI selector, workspace hint, outer-source warning, and conflict rendering', () => {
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
      const { vmClient, tabProps, tree: initTree } = await mountPluginsTab(routes)

      try {
        let tree = initTree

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

describe('Physical ws, trailing-space POSIX, UI projection, redaction, empty dump & shell argv', () => {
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

      // 5. runDiagnose(..., { dump: true }) with silent exit-0 empty dump -> failed + not HEALTHY
      const silentDsh = writeFakeCli(root, 'dsh-silent-r2', 'process.exit(0)\n')
      const profDir = seedFakeProfile(join(root, 'prof'))
      const diag = await runDiagnose({ profileDir: profDir, dshCli: silentDsh, dump: true })
      assert.equal(diag.dumpStatus, 'failed')
      assert.equal(diag.ok, false)
      assert.ok(diag.issues.length > 0)
      assert.equal(diag.summary.includes('HEALTHY'), false)

      // 6. formatShellCommand (no JSON \\ doubling, safe $HOME/$(id)), --flag-id -> --source, create --force warning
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

describe('Host-path redaction, EACCES isolation, internal interface boundary & command quoting', () => {
  it('redacts absolute main & parens paths, isolates EACCES & error catch, and quotes all commands', async () => {
    await withTempDir('tc-r3-p16-', async (root) => {
      // 1. Absolute main in prototype leaks ZERO host path in UI project-plan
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

      // 2. Parentheses in Windows/POSIX paths fully redacted without leftover suffix
      const winParen = redactHostPaths('Read failed: C:\\Users\\Jane (Work)\\repo\\x.js: EACCES')
      const winProg = redactHostPaths('Missing C:\\Program Files (x86)\\My App\\bin\\dsh.cmd (bad)')
      const posixParen = redactHostPaths('Error in /Users/Jane (Work)/repo/x.js (bad)')
      assert.equal(winParen.includes('Jane'), false, winParen)
      assert.equal(winParen.includes('repo'), false, winParen)
      assert.equal(winProg.includes('Program Files'), false, winProg)
      assert.equal(winProg.includes('dsh.cmd'), false, winProg)
      assert.equal(posixParen.includes('Jane'), false, posixParen)
      assert.equal(posixParen.includes('repo'), false, posixParen)

      // 3. EACCES workspace isolated + connection catch does not re-throw when getter throws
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

      // 4. Spaced packages/My Plugin verify commands, verify/plan, nextSteps cd, and win32 @ quoting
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

describe('client.js unified workspace switch, stale-response drop & empty-project reset', () => {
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

describe('client.js empty-workspace selection & late same-workspace project inspect drop', () => {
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
