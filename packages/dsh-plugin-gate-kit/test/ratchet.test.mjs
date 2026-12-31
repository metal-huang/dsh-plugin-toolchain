import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runRatchetTighten } from '../src/index.mjs'
import {
  installFakeEslint,
  installFakeJscpd,
  installFakePrettier,
  makeTempRepo,
  setFakeEslintResults,
  setFakeJscpdFixture,
  writeRepoFile,
} from './_fixtures.mjs'

function readJson(root, rel) {
  return JSON.parse(readFileSync(join(root, rel), 'utf8'))
}

test('runRatchetTighten seeds missing baselines, tightens downward, and refuses upward drift without seed', async (t) => {
  const root = makeTempRepo(t, 'gk-ratchet-')
  installFakeEslint(root, {
    version: '9.99.0',
    results: [{ relPath: 'src/a.mjs', errorCount: 0, warningCount: 5, messages: [] }],
  })
  installFakeJscpd(root, {
    output: 'Found 4 exact clones with 50(2.5%) duplicated lines in 5 files\n',
  })
  installFakePrettier(root)
  writeRepoFile(root, 'src/a.mjs', '// DIRTY\nexport const a = 1\n')
  writeRepoFile(root, 'src/b.mjs', '// DIRTY\nexport const b = 2\n')

  // 1) Cold repo creates all three baselines.
  const first = await runRatchetTighten({
    root,
    dupScanRoots: ['src'],
    formatScanRoots: ['src'],
    silent: true,
  })
  assert.equal(first.ok, true)
  assert.equal(readJson(root, 'gate/lint_baseline.json').max_warnings, 5)
  assert.equal(readJson(root, 'gate/dup_baseline.json').clones, 4)
  assert.deepEqual(readJson(root, 'gate/format_baseline.json').files, ['src/a.mjs', 'src/b.mjs'])

  // 2) Improvements tighten all three downward.
  setFakeEslintResults(root, [
    { relPath: 'src/a.mjs', errorCount: 0, warningCount: 2, messages: [] },
  ])
  setFakeJscpdFixture(root, {
    output: 'Found 2 exact clones with 20(1.0%) duplicated lines in 5 files\n',
    exitCode: 0,
  })
  writeRepoFile(root, 'src/a.mjs', 'export const a = 1\n')

  const tighter = await runRatchetTighten({
    root,
    dupScanRoots: ['src'],
    formatScanRoots: ['src'],
    silent: true,
  })
  assert.equal(tighter.lint.updated, true)
  assert.equal(readJson(root, 'gate/lint_baseline.json').max_warnings, 2)
  assert.equal(readJson(root, 'gate/dup_baseline.json').clones, 2)
  assert.deepEqual(readJson(root, 'gate/format_baseline.json').files, ['src/b.mjs'])

  // 3) Upward regressions are NOT raised without seed: true.
  setFakeEslintResults(root, [
    { relPath: 'src/a.mjs', errorCount: 0, warningCount: 7, messages: [] },
  ])
  setFakeJscpdFixture(root, {
    output: 'Found 6 exact clones with 80(4.0%) duplicated lines in 5 files\n',
    exitCode: 0,
  })
  writeRepoFile(root, 'src/c.mjs', '// DIRTY\nexport const c = 3\n')

  const blocked = await runRatchetTighten({
    root,
    dupScanRoots: ['src'],
    formatScanRoots: ['src'],
    silent: true,
  })
  assert.equal(blocked.lint.updated, false)
  assert.equal(blocked.lint.raised, true)
  assert.equal(blocked.dup.updated, false)
  assert.equal(blocked.dup.raised, true)
  assert.deepEqual(blocked.format.regressed, ['src/c.mjs'])
  assert.equal(readJson(root, 'gate/lint_baseline.json').max_warnings, 2)
  assert.equal(readJson(root, 'gate/dup_baseline.json').clones, 2)
  assert.deepEqual(readJson(root, 'gate/format_baseline.json').files, ['src/b.mjs'])

  // 4) Passing seed: true explicitly accepts the new higher ceilings.
  const seeded = await runRatchetTighten({
    root,
    dupScanRoots: ['src'],
    formatScanRoots: ['src'],
    seed: true,
    silent: true,
  })
  assert.equal(seeded.lint.seeded, true)
  assert.equal(seeded.dup.seeded, true)
  assert.equal(readJson(root, 'gate/lint_baseline.json').max_warnings, 7)
  assert.equal(readJson(root, 'gate/dup_baseline.json').clones, 6)
  assert.deepEqual(readJson(root, 'gate/format_baseline.json').files, ['src/b.mjs', 'src/c.mjs'])
})

test('runRatchetTighten prevents freezing new dirty files when format baseline is already empty', async (t) => {
  const root = makeTempRepo(t, 'gk-ratchet-empty-fmt-')
  installFakePrettier(root)
  writeRepoFile(root, 'gate/format_baseline.json', JSON.stringify({ files: [] }))
  writeRepoFile(root, 'src/new_dirty.mjs', '// DIRTY\n')

  const res = await runRatchetTighten({
    root,
    lintBaselineFile: null,
    dupBaselineFile: null,
    formatScanRoots: ['src'],
    silent: true,
  })
  assert.equal(res.lint, null)
  assert.equal(res.dup, null)
  assert.deepEqual(res.format.regressed, ['src/new_dirty.mjs'])
  assert.deepEqual(readJson(root, 'gate/format_baseline.json').files, [])
})
