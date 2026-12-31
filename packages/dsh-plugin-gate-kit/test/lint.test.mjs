import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runLintGate } from '../src/index.mjs'
import { installFakeEslint, makeTempRepo, writeRepoFile } from './_fixtures.mjs'

const WORKSPACE_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

test('runLintGate passes when errors === 0 and warnings <= baseline', async (t) => {
  const root = makeTempRepo(t, 'gk-lint-')
  installFakeEslint(root, {
    version: '9.99.0',
    results: [
      {
        relPath: 'src/a.mjs',
        errorCount: 0,
        warningCount: 2,
        messages: [
          { line: 3, ruleId: 'complexity', severity: 1, message: 'Too complex' },
          { line: 9, ruleId: 'max-params', severity: 1, message: 'Too many params' },
        ],
      },
    ],
  })
  writeRepoFile(
    root,
    'gate/lint_baseline.json',
    JSON.stringify({ max_warnings: 2, tool_version: '9.99.0' }),
  )

  const res = await runLintGate({ root, reportFile: 'gate/reports/eslint.json', silent: true })
  assert.equal(res.ok, true)
  assert.equal(res.errors, 0)
  assert.equal(res.warnings, 2)
  assert.equal(res.limit, 2)
  assert.equal(res.files.length, 1)
  assert.equal(res.files[0].file, 'src/a.mjs')
  assert.equal(res.toolVersion, '9.99.0')

  const reportPath = join(root, 'gate', 'reports', 'eslint.json')
  assert.ok(existsSync(reportPath))
  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  assert.equal(report[0].file, 'src/a.mjs')
})

test('runLintGate fails on lint errors or warnings exceeding baseline', async (t) => {
  const root = makeTempRepo(t, 'gk-lint-fail-')
  installFakeEslint(root, {
    results: [
      {
        relPath: 'src/bad.mjs',
        errorCount: 1,
        warningCount: 0,
        messages: [{ line: 1, ruleId: 'no-undef', severity: 2, message: 'x is not defined' }],
      },
    ],
  })
  writeRepoFile(root, 'gate/lint_baseline.json', JSON.stringify({ max_warnings: 5 }))

  const errRes = await runLintGate({ root, silent: true })
  assert.equal(errRes.ok, false)
  assert.equal(errRes.errors, 1)

  installFakeEslint(root, {
    results: [
      {
        relPath: 'src/warn.mjs',
        errorCount: 0,
        warningCount: 4,
        messages: [{ line: 2, ruleId: 'complexity', severity: 1, message: 'Too complex' }],
      },
    ],
  })
  writeRepoFile(root, 'gate/lint_baseline.json', JSON.stringify({ max_warnings: 2 }))

  const warnRes = await runLintGate({ root, silent: true })
  assert.equal(warnRes.ok, false)
  assert.equal(warnRes.warnings, 4)
  assert.equal(warnRes.limit, 2)
})

test('runLintGate without baseline passes when errors === 0 and fails when errors > 0', async (t) => {
  const root = makeTempRepo(t, 'gk-lint-nobase-')
  installFakeEslint(root, {
    results: [
      {
        relPath: 'src/a.mjs',
        errorCount: 0,
        warningCount: 3,
        messages: [{ line: 1, ruleId: 'complexity', severity: 1, message: 'warn' }],
      },
    ],
  })
  const okRes = await runLintGate({ root, silent: true })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.limit, null)
  assert.equal(okRes.hasBaseline, false)

  installFakeEslint(root, {
    results: [
      {
        relPath: 'src/a.mjs',
        errorCount: 1,
        warningCount: 0,
        messages: [{ line: 1, ruleId: 'no-undef', severity: 2, message: 'err' }],
      },
    ],
  })
  const badRes = await runLintGate({ root, silent: true })
  assert.equal(badRes.ok, false)
  assert.equal(badRes.limit, null)
})

test('runLintGate integrates with real workspace eslint', async () => {
  const res = await runLintGate({
    root: WORKSPACE_ROOT,
    targets: ['packages/dsh-plugin-gate-kit/src/commit.mjs'],
    silent: true,
  })
  assert.equal(res.ok, true)
  assert.equal(res.errors, 0)
  assert.equal(res.warnings, 0)
})
