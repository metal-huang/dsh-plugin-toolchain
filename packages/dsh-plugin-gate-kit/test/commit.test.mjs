import test from 'node:test'
import assert from 'node:assert/strict'
import { checkCommitMsgFile, DEFAULT_COMMIT_TYPES, validateCommitSubject } from '../src/index.mjs'
import { makeTempRepo, writeRepoFile } from './_fixtures.mjs'

test('validateCommitSubject accepts standard Conventional Commits', () => {
  assert.deepEqual(validateCommitSubject('feat: add lint gate'), [])
  assert.deepEqual(validateCommitSubject('fix(gate-kit): handle CRLF lines'), [])
  assert.deepEqual(validateCommitSubject('refactor(core)!: drop legacy hook'), [])
  for (const type of DEFAULT_COMMIT_TYPES) {
    assert.deepEqual(validateCommitSubject(`${type}: valid subject`), [])
  }
})

test('validateCommitSubject handles git-generated exemptions and allowGitGenerated=false', () => {
  const generated = [
    'Merge branch "main" into feature',
    'Revert "feat: add lint gate"',
    'fixup! feat: add lint gate',
    'squash! feat: add lint gate',
    'amend! feat: add lint gate',
  ]
  for (const subject of generated) {
    assert.deepEqual(validateCommitSubject(subject), [])
    assert.ok(validateCommitSubject(subject, { allowGitGenerated: false }).length > 0)
  }
})

test('validateCommitSubject rejects invalid subjects with clear reasons', () => {
  assert.deepEqual(validateCommitSubject(''), ['subject must not be empty'])
  assert.deepEqual(validateCommitSubject('   '), ['subject must not be empty'])
  assert.match(validateCommitSubject('missing colon')[0], /type\(scope\): description/)
  assert.match(validateCommitSubject('wip: not allowed')[0], /type "wip" is not one of/)
  assert.match(validateCommitSubject('feat: trailing dot.')[0], /must not end with a period/)
  assert.match(validateCommitSubject(`feat: ${'a'.repeat(70)}`)[0], /limit is 72/)
})

test('validateCommitSubject supports configurable types and maxLength', () => {
  assert.deepEqual(validateCommitSubject('release: v1.0.0', { types: ['release', 'fix'] }), [])
  assert.ok(validateCommitSubject('feat: disallowed', { types: ['release', 'fix'] }).length > 0)
  assert.deepEqual(validateCommitSubject(`feat: ${'x'.repeat(80)}`, { maxLength: 100 }), [])
  assert.ok(validateCommitSubject('feat: too long for 10', { maxLength: 10 }).length > 0)
})

test('checkCommitMsgFile strips comment lines, handles CRLF, and validates first line', (t) => {
  const dir = makeTempRepo(t, 'gk-commit-')
  const goodFile = writeRepoFile(
    dir,
    'COMMIT_EDITMSG',
    '# Please enter the commit message\r\nfeat(gate): wire reusable runners\r\n\r\nBody line\r\n# comment',
  )
  const good = checkCommitMsgFile(goodFile, { silent: true })
  assert.equal(good.ok, true)
  assert.equal(good.subject, 'feat(gate): wire reusable runners')
  assert.deepEqual(good.problems, [])

  const badFile = writeRepoFile(dir, 'BAD_EDITMSG', '# comment\nbad subject.\n')
  const bad = checkCommitMsgFile(badFile, { silent: true })
  assert.equal(bad.ok, false)
  assert.equal(bad.subject, 'bad subject.')
  assert.ok(bad.problems.length > 0)

  const missing = checkCommitMsgFile('', { silent: true })
  assert.equal(missing.ok, false)
  assert.ok(missing.problems.length > 0)
})
