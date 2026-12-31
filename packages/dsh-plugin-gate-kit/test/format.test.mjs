import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runFormatGate } from '../src/index.mjs'
import { installFakePrettier, makeTempRepo, writeRepoFile } from './_fixtures.mjs'

const WORKSPACE_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

test('runFormatGate passes when all non-frozen files are clean and skips frozen/ignored files', async (t) => {
  const root = makeTempRepo(t, 'gk-fmt-')
  installFakePrettier(root)
  writeRepoFile(root, 'src/clean.mjs', 'export const ok = 1\n')
  writeRepoFile(root, 'src/frozen.mjs', '// DIRTY\nexport const old = 1\n')
  writeRepoFile(root, 'src/ignored.mjs', '// IGNORED\n// DIRTY\n')
  writeRepoFile(root, 'src/node_modules/nested/bad.mjs', '// DIRTY\n')
  writeRepoFile(root, 'gate/format_baseline.json', JSON.stringify({ files: ['src/frozen.mjs'] }))

  const res = await runFormatGate({ root, scanRoots: ['src'], silent: true })
  assert.equal(res.ok, true)
  assert.equal(res.checked, 1)
  assert.equal(res.frozenCount, 1)
  assert.deepEqual(res.dirty, [])
})

test('runFormatGate fails on dirty files outside baseline and supports scanFiles + extensions', async (t) => {
  const root = makeTempRepo(t, 'gk-fmt-dirty-')
  installFakePrettier(root)
  writeRepoFile(root, 'src/dirty.ts', '// DIRTY\nexport const x = 1\n')
  writeRepoFile(root, 'extra/custom.js', '// DIRTY\n')
  writeRepoFile(root, 'src/readme.md', '// DIRTY\n')

  const res = await runFormatGate({
    root,
    scanRoots: ['src'],
    scanFiles: ['extra/custom.js'],
    extensions: ['ts'],
    silent: true,
  })
  assert.equal(res.ok, false)
  assert.equal(res.checked, 2)
  assert.deepEqual(res.dirty, ['src/dirty.ts', 'extra/custom.js'])
})

test('runFormatGate integrates with real workspace prettier', async () => {
  const res = await runFormatGate({
    root: WORKSPACE_ROOT,
    scanRoots: [],
    scanFiles: ['packages/dsh-plugin-gate-kit/src/commit.mjs'],
    silent: true,
  })
  assert.equal(res.ok, true)
  assert.equal(res.checked, 1)
  assert.deepEqual(res.dirty, [])
})
