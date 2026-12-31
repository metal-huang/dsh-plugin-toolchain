import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Create an isolated temp repo dir with a minimal package.json and register cleanup on `t`.
 * @param {import('node:test').TestContext} t
 * @param {string} [prefix]
 */
export function makeTempRepo(t, prefix = 'gate-kit-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'tmp-repo', type: 'module' }, null, 2),
  )
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/** Write a file inside a temp repo, creating parent directories automatically. */
export function writeRepoFile(root, rel, content) {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  return full
}

/** Install a fake `eslint` package into `<root>/node_modules/eslint`. */
export function installFakeEslint(root, { version = '9.99.0', results = [] } = {}) {
  const pkgDir = join(root, 'node_modules', 'eslint')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'eslint', version, type: 'module', main: './index.mjs' }),
  )
  writeFileSync(
    join(pkgDir, 'index.mjs'),
    `import { readFileSync } from 'node:fs'
import { join } from 'node:path'
export class ESLint {
  constructor(opts) { this.cwd = opts?.cwd ?? process.cwd() }
  async lintFiles(targets) {
    const data = JSON.parse(readFileSync(join(this.cwd, 'node_modules', 'eslint', 'fixture.json'), 'utf8'))
    return data.map((r) => ({ ...r, filePath: join(this.cwd, r.relPath), targets }))
  }
}
`,
  )
  writeFileSync(join(pkgDir, 'fixture.json'), JSON.stringify(results))
}

/** Update fake eslint fixture results without reinstalling the package. */
export function setFakeEslintResults(root, results) {
  writeFileSync(join(root, 'node_modules', 'eslint', 'fixture.json'), JSON.stringify(results))
}

/** Install a fake `jscpd` runner into `<root>/node_modules/jscpd/run-jscpd.js`. */
export function installFakeJscpd(root, { output = '', exitCode = 0, captureArgsFile = null } = {}) {
  const pkgDir = join(root, 'node_modules', 'jscpd')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'jscpd', version: '5.0.0', bin: { jscpd: './run-jscpd.js' } }),
  )
  writeFileSync(
    join(pkgDir, 'run-jscpd.js'),
    `const fs = require('node:fs')
const path = require('node:path')
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture.json'), 'utf8'))
if (cfg.captureArgsFile) {
  fs.writeFileSync(cfg.captureArgsFile, JSON.stringify(process.argv.slice(2)))
}
if (cfg.exitCode) {
  process.stderr.write(cfg.output)
  process.exit(cfg.exitCode)
}
process.stdout.write(cfg.output)
`,
  )
  writeFileSync(join(pkgDir, 'fixture.json'), JSON.stringify({ output, exitCode, captureArgsFile }))
}

/** Update fake jscpd output/exitCode in place. */
export function setFakeJscpdFixture(root, cfg) {
  writeFileSync(join(root, 'node_modules', 'jscpd', 'fixture.json'), JSON.stringify(cfg))
}

/**
 * Install a fake `prettier` package into `<root>/node_modules/prettier`.
 * Files containing `// DIRTY` fail `prettier.check()`; files containing `// IGNORED` are ignored.
 */
export function installFakePrettier(root) {
  const pkgDir = join(root, 'node_modules', 'prettier')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'prettier', version: '3.99.0', type: 'module', main: './index.mjs' }),
  )
  writeFileSync(
    join(pkgDir, 'index.mjs'),
    `import { readFileSync } from 'node:fs'
const api = {
  async getFileInfo(filePath) {
    const text = readFileSync(filePath, 'utf8')
    return { ignored: text.includes('// IGNORED') }
  },
  async resolveConfig() { return { semi: false } },
  async check(source) { return !source.includes('// DIRTY') },
}
export default api
`,
  )
}
