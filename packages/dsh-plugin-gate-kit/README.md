# dsh-plugin-gate-kit

English | [简体中文](https://github.com/metal-huang/dsh-plugin-toolchain/blob/master/docs/zh-CN/dsh-plugin-gate-kit.md)

Reusable, zero-dependency quality-gate engine and cross-OS native-package preflight for DSH plugin repositories. Replace copy-pasted `gate/*.mjs` scripts across repos with thin wrappers backed by versioned gate runners (Conventional Commits, ESLint warning ratchet, jscpd duplication ratchet, Prettier frozen-file format gate, and downward-only ratchet tightening).

> Part of [**dsh-plugin-toolchain**](https://github.com/metal-huang/dsh-plugin-toolchain) — the 14-package engineering, pre-install security auditing, isolated runtime, benchmarking, and quality-gate toolchain for DeepSeek Harness (DSH) plugins ([architecture guide](https://metal-huang.github.io/dsh/toolchain/)).

| Stage | Packages |
|---|---|
| **Scaffold & Unit** | [dsh-plugin-scaffold-kit](https://www.npmjs.com/package/dsh-plugin-scaffold-kit) · [dsh-plugin-testkit](https://www.npmjs.com/package/dsh-plugin-testkit) |
| **Isolated E2E & UI** | [dsh-plugin-e2e](https://www.npmjs.com/package/dsh-plugin-e2e) · [dsh-isolated-env](https://www.npmjs.com/package/dsh-isolated-env) · [dsh-llm-mock](https://www.npmjs.com/package/dsh-llm-mock) · [dsh-plugin-ui-actions](https://www.npmjs.com/package/dsh-plugin-ui-actions) · [dsh-session-assert](https://www.npmjs.com/package/dsh-session-assert) |
| **Benchmark & Diagnose** | [dsh-plugin-bench](https://www.npmjs.com/package/dsh-plugin-bench) · [dsh-plugin-compat](https://www.npmjs.com/package/dsh-plugin-compat) · [dsh-plugin-diagnose](https://www.npmjs.com/package/dsh-plugin-diagnose) · [dsh-plugin-repro](https://www.npmjs.com/package/dsh-plugin-repro) |
| **Release & Gate** | [dsh-plugin-publish-check](https://www.npmjs.com/package/dsh-plugin-publish-check) · **dsh-plugin-gate-kit** *(this package)* |

## Install

```bash
npm i -D dsh-plugin-gate-kit
```

`dsh-plugin-gate-kit` has **zero runtime dependencies**. Gate runners dynamically resolve `eslint`, `prettier`, and `jscpd` from the target repository's own `node_modules`.

## Quick start

```bash
# is this node_modules safe for the current OS?
npx dsh-plugin-gate-kit preflight

# scaffold gate/preflight.mjs into a repo (idempotent)
npx dsh-plugin-gate-kit init --dir .

# preflight + what gate pieces already exist
npx dsh-plugin-gate-kit check --dir .
```

### Thin repo wrappers

```js
// gate/lint_runner.mjs
import { runLintGate } from 'dsh-plugin-gate-kit'

const res = await runLintGate({ root: process.cwd() })
if (!res.ok) process.exit(1)
```

```js
// gate/dup_check.mjs
import { runDupGate } from 'dsh-plugin-gate-kit'

const res = runDupGate({ root: process.cwd(), scanRoots: ['packages', 'gate'] })
if (!res.ok) process.exit(1)
```

```js
// gate/format_check.mjs
import { runFormatGate } from 'dsh-plugin-gate-kit'

const res = await runFormatGate({ root: process.cwd(), scanRoots: ['packages', 'gate', 'scripts'] })
if (!res.ok) process.exit(1)
```

```js
// gate/commit_msg.mjs
import { checkCommitMsgFile } from 'dsh-plugin-gate-kit'

const res = checkCommitMsgFile(process.argv[2])
if (!res.ok) process.exit(1)
```

```js
// gate/ratchet_tighten.mjs
import { runRatchetTighten } from 'dsh-plugin-gate-kit'

await runRatchetTighten({ root: process.cwd(), seed: process.argv.includes('--seed') })
```

## Usage / API

### CLI

| Command | What it does |
|---|---|
| `preflight` | Detect native packages belonging to a different OS. **Default** — running with no subcommand does this |
| `init` | Write `gate/preflight.mjs` (skipped if it already exists) and print wiring suggestions |
| `check` | Run the preflight **and** report which gate components and `package.json` scripts already exist |

### Options

| Option | Default | Meaning |
|---|---|---|
| `--dir <dir>` | `.` | Directory whose `node_modules` is inspected (for `init`, where `gate/` is written). Accepts both `--dir <dir>` and `--dir=<dir>` |
| `--help`, `-h`, `help` | — | Print usage and exit `0` |

The subcommand must come **first**. `dsh-plugin-gate-kit --dir .` is rejected as `未知子命令: --dir` (exit `2`).

### Exit codes

| Code | Meaning |
|---|---|
| `0` | `preflight` clean / `init` succeeded / `check` found no platform problems |
| `1` | Platform native-package problems found (both `preflight` and `check`) |
| `2` | Usage error: unknown subcommand |

### Programmatic API

#### Preflight

```js
import { checkNative, assertNativePlatform, renderPreflightScript } from 'dsh-plugin-gate-kit'

const problems = checkNative(process.cwd())  // [] = clean
assertNativePlatform(process.cwd())          // throws when problems exist
```

| Export | Signature | Returns / does |
|---|---|---|
| `checkNative` | `checkNative(dir)` | Array of `{ type, pkg, detail }`; empty array means clean |
| `assertNativePlatform` | `assertNativePlatform(dir = process.cwd())` | Throws an `Error` listing every problem, with the fix hint |
| `renderPreflightScript` | `renderPreflightScript()` | Returns the full `gate/preflight.mjs` source string generated by `init` |

`type` is either `'wrong-os'` (a native package for another platform) or `'missing-current'` (jscpd installed but its current-platform binary is absent).

#### Quality-Gate Runners

| Export | Signature | Returns |
|---|---|---|
| `DEFAULT_COMMIT_TYPES` | `readonly string[]` | Default Conventional Commit types (`feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `ci`, `build`, `style`, `revert`) |
| `validateCommitSubject` | `validateCommitSubject(subject, { allowGitGenerated?, types?, maxLength? }?)` | `string[]` of problems (empty array = valid) |
| `checkCommitMsgFile` | `checkCommitMsgFile(msgFile, { allowGitGenerated?, types?, maxLength?, silent? }?)` | `{ ok, subject, problems }` |
| `runLintGate` | `await runLintGate({ root?, baselineFile?, targets?, reportFile?, silent? }?)` | `{ ok, errors, warnings, limit, files, toolVersion, hasBaseline }` |
| `runDupGate` | `runDupGate({ root?, baselineFile?, scanRoots?, minTokens?, ignore?, runPreflight?, silent? }?)` | `{ ok, parsed, measured, baseline, over, hasBaseline }` |
| `runFormatGate` | `await runFormatGate({ root?, baselineFile?, scanRoots?, scanFiles?, extensions?, silent? }?)` | `{ ok, checked, frozenCount, dirty, hasBaseline }` |
| `runRatchetTighten` | `await runRatchetTighten({ root?, lintBaselineFile?, dupBaselineFile?, formatBaselineFile?, lintTargets?, dupScanRoots?, dupMinTokens?, dupIgnore?, dupRunPreflight?, formatScanRoots?, formatScanFiles?, formatExtensions?, seed?, silent? }?)` | `{ ok, lint, dup, format }` |
| `readBaseline` | `readBaseline(file)` | Parsed JSON object or `undefined` when missing/invalid |
| `relPath` | `relPath(root, absolute)` | Repo-relative path normalized with forward slashes |

## What the preflight detects

It reads `<dir>/node_modules` (scoped packages included) and matches directory names against:

```text
(?:@scope/)?<name>-(windows|linux|darwin)-(x64|arm64|ia32)(-|$)
```

| Rule | Example | Reported as |
|---|---|---|
| Native package for a different OS | `jscpd-linux-x64-gnu` on Windows | `wrong-os` |
| jscpd present but no `jscpd-<currentOS>-*` | `jscpd` installed, no `jscpd-windows-*` | `missing-current` |

The failure message tells you the fix: **reinstall with `npm ci` on the current system** — do not edit `package.json` / `package-lock.json`. Sharing one `node_modules` between Windows and WSL is what causes the mismatch, because npm rewrites `optionalDependencies` native packages for whatever platform is installing.

A missing `node_modules` is not an error — it returns an empty array.

## Notes

- The scaffolded `gate/preflight.mjs` is generated by `renderPreflightScript()`, which embeds this package's full `src/preflight.mjs` implementation so it never drifts.
- The generated script's CLI entry accepts an optional positional directory argument: `node gate/preflight.mjs [dir]`.
- `--dir` accepts both `--dir <dir>` and `--dir=<dir>` (default `.`).
- `init` never overwrites an existing `gate/preflight.mjs`.
- Requires **Node >= 22.15.0** (repo-wide baseline).

## License

MIT
