import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runDupGate } from '../src/index.mjs'
import { installFakeJscpd, makeTempRepo, writeRepoFile } from './_fixtures.mjs'

test('runDupGate passes within baseline and treats percentage increase as advisory', (t) => {
  const root = makeTempRepo(t, 'gk-dup-')
  const argsFile = join(root, 'captured-args.json')
  installFakeJscpd(root, {
    output: 'Found 2 exact clones with 30(1.8%) duplicated lines in 4 files\n',
    captureArgsFile: argsFile,
  })
  writeRepoFile(
    root,
    'gate/dup_baseline.json',
    JSON.stringify({ clones: 3, lines: 40, percentage: 1.0 }),
  )

  const res = runDupGate({
    root,
    scanRoots: ['src', 'lib'],
    minTokens: 60,
    ignore: ['**/*.md', '**/*.json'],
    runPreflight: false,
    silent: true,
  })
  assert.equal(res.ok, true)
  assert.equal(res.parsed, true)
  assert.deepEqual(res.measured, { clones: 2, lines: 30, percentage: 1.8 })
  assert.deepEqual(res.over, [])

  const capturedArgs = JSON.parse(readFileSync(argsFile, 'utf8'))
  assert.deepEqual(capturedArgs, [
    'src',
    'lib',
    '--min-tokens',
    '60',
    '--ignore',
    '**/*.md,**/*.json',
    '--reporters',
    'console',
    '--silent',
  ])
})

test('runDupGate fails when clones or lines exceed baseline (including non-zero jscpd exit)', (t) => {
  const root = makeTempRepo(t, 'gk-dup-over-')
  installFakeJscpd(root, {
    output: 'Found 5 exact clones with 90(3.2%) duplicated lines in 10 files\n',
    exitCode: 1,
  })
  writeRepoFile(
    root,
    'gate/dup_baseline.json',
    JSON.stringify({ clones: 3, lines: 40, percentage: 2.0 }),
  )

  const res = runDupGate({ root, runPreflight: false, silent: true })
  assert.equal(res.ok, false)
  assert.equal(res.over.length, 2)
  assert.match(res.over[0], /clones 5 > 3/)
  assert.match(res.over[1], /lines 90 > 40/)
})

test('runDupGate succeeds without baseline and fails when jscpd output cannot be parsed', (t) => {
  const root = makeTempRepo(t, 'gk-dup-edge-')
  installFakeJscpd(root, {
    output: 'Found 0 exact clones with 0(0%) duplicated lines in 1 files\n',
  })
  const noBase = runDupGate({ root, runPreflight: false, silent: true })
  assert.equal(noBase.ok, true)
  assert.equal(noBase.hasBaseline, false)

  installFakeJscpd(root, { output: 'unexpected crash output\n', exitCode: 2 })
  const unparsed = runDupGate({ root, runPreflight: false, silent: true })
  assert.equal(unparsed.ok, false)
  assert.equal(unparsed.parsed, false)
})

test('runDupGate honors runPreflight option', (t) => {
  const root = makeTempRepo(t, 'gk-dup-preflight-')
  installFakeJscpd(root, {
    output: 'Found 0 exact clones with 0(0%) duplicated lines in 1 files\n',
  })
  // jscpd exists without a matching platform binary -> preflight throws when enabled
  mkdirSync(join(root, 'node_modules', 'jscpd-windows-x64-msvc'), { recursive: true })
  mkdirSync(join(root, 'node_modules', 'jscpd-darwin-arm64'), { recursive: true })

  assert.throws(() => runDupGate({ root, runPreflight: true, silent: true }), /平台原生包不匹配/)
  const skipped = runDupGate({ root, runPreflight: false, silent: true })
  assert.equal(skipped.ok, true)
})
