// Verify worker, V2 tool registration contract, diagnose silent-exit, and CLI/pre-write regression suite.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveHome } from 'dsh-isolated-env'
import {
  CREATED_PLUGINS_DIR,
  applyCreate,
  createToolchainTools,
  formatTiersSummary,
  planCreate,
  planGraduate,
  runDiagnose,
  runVerify,
} from '../src/index.mjs'
import { formatShellArg } from '../src/project/plan.mjs'
import {
  seedFakeProfile,
  withTempDir,
  writeFakeCli,
  writeProto,
  writeStubDshCli,
} from './_helpers.mjs'

describe('Verify worker env forwarding (DRY_RUN/NO_SWEEP/DSH_CLI/--channel) & V2 dryRun', () => {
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
        const dshIdx = captured.argv.indexOf('--dsh')
        assert.ok(dshIdx >= 0 && captured.argv[dshIdx + 1] === stubDsh)
        const chIdx = captured.argv.indexOf('--channel')
        assert.ok(chIdx >= 0 && captured.argv[chIdx + 1] === 'chrome')
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
        if (keptHome) {
          const cleanRes = await safeRemoveHome(keptHome, { reason: 'test-cleanup' })
          const cleanOk =
            cleanRes.removed === true ||
            cleanRes.reason === 'missing' ||
            (prevEnv.DSH_E2E_DRY_RUN === '1' && cleanRes.dryRun === true)
          assert.equal(cleanOk, true, `safeRemoveHome failed: ${JSON.stringify(cleanRes)}`)
        }
      }
    })
  })
})

describe('V2 spyCtx.tools.register bidirectional alignment with DSH 0.4.0-rc.1', () => {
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
          'invalid output.schema.type',
          `export function apply(ctx) { ctx.tools?.register({ name: 'bad_type', description: 'x', parameters: { type: 'object', properties: {} }, output: { schema: { type: 'object', properties: { a: { type: 'bogus' } } }, render: () => [] }, async execute() { return {} } }) }\n`,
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

describe('V2 tool contract 1:1 alignment with DSH 0.4.0-rc.1', () => {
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

describe('V2 tool name/params warnings & pre-write target type checks', () => {
  it('P2/#5 & pre-write target type checks: raw tool name/non-plain params and dir/file parent blocks', async () => {
    await withTempDir('tc-r3-p25-precheck-', async (root) => {
      // 1. Raw tool name whitespace warning + non-plain parameters object accepted with warning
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

      // 2. Pre-write type conflicts: existing directory at index.js & regular file at parent `src`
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
})

describe('Empty dump-config/diagnose handling, --force warning, --workspace in plan tool, catalog count', () => {
  it('surfaces silent-exit hint in runDiagnose, fails V2 runtime on empty exit-0 dump, and checks P2-4 contracts', async () => {
    await withTempDir('tc-p22-p24-', async (root) => {
      const silentDsh = writeFakeCli(root, 'dsh-silent', 'process.exit(0)\n')

      // 1. runDiagnose surfaces dshVersionHint (both profile and non-profile dirs)
      const profDir = seedFakeProfile(join(root, 'fake-profile'))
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

      // 3. --force warning + safe quoting + list_prototypes --workspace + catalog 7 tools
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
      assert.ok(forcedPlan.recommendedArgv.includes('my proto'))
      assert.ok(forcedPlan.recommendedCommand.includes(formatShellArg('my proto')))

      const tools = createToolchainTools({})
      const planTool = tools.find((t) => t.name === 'dsh_toolchain_project_plan')
      const listRes = await planTool.execute({ action: 'list_prototypes', dir: ws })
      assert.ok(listRes.recommendedCommand.includes(`--workspace ${formatShellArg(ws)}`))
      assert.match(formatTiersSummary(), /7 read-only/)
    })
  })
})
