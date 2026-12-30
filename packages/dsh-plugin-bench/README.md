# dsh-plugin-bench

English | [简体中文](https://github.com/metal-huang/dsh-plugin-toolchain/blob/master/docs/zh-CN/dsh-plugin-bench.md)

Measure what a plugin costs per turn: run an `e2e` config N times and report wall-clock latency (`min` / `mean` / `trimmedMean` / `p50` / `p95` / `max` / `stddev` / `IQR`) plus pass rate, optionally diffing against a baseline config (sequentially or with `--interleaved` paired A/B rounds).

> Part of [**dsh-plugin-toolchain**](https://github.com/metal-huang/dsh-plugin-toolchain) — the 14-package engineering, pre-install security auditing, isolated runtime, benchmarking, and quality-gate toolchain for DeepSeek Harness (DSH) plugins ([architecture guide](https://metal-huang.github.io/dsh/toolchain/)).

| Stage | Packages |
|---|---|
| **Scaffold & Unit** | [dsh-plugin-scaffold-kit](https://www.npmjs.com/package/dsh-plugin-scaffold-kit) · [dsh-plugin-testkit](https://www.npmjs.com/package/dsh-plugin-testkit) |
| **Isolated E2E & UI** | [dsh-plugin-e2e](https://www.npmjs.com/package/dsh-plugin-e2e) · [dsh-isolated-env](https://www.npmjs.com/package/dsh-isolated-env) · [dsh-llm-mock](https://www.npmjs.com/package/dsh-llm-mock) · [dsh-plugin-ui-actions](https://www.npmjs.com/package/dsh-plugin-ui-actions) · [dsh-session-assert](https://www.npmjs.com/package/dsh-session-assert) |
| **Benchmark & Diagnose** | **dsh-plugin-bench** *(this package)* · [dsh-plugin-compat](https://www.npmjs.com/package/dsh-plugin-compat) · [dsh-plugin-diagnose](https://www.npmjs.com/package/dsh-plugin-diagnose) · [dsh-plugin-repro](https://www.npmjs.com/package/dsh-plugin-repro) |
| **Release & Gate** | [dsh-plugin-publish-check](https://www.npmjs.com/package/dsh-plugin-publish-check) · [dsh-plugin-gate-kit](https://www.npmjs.com/package/dsh-plugin-gate-kit) |

## Install

```bash
npm i -D dsh-plugin-bench
```

`dsh-plugin-e2e` is a hard dependency and must be resolvable — `bench` locates its CLI through `require.resolve('dsh-plugin-e2e')` and then spawns `bin/dsh-plugin-e2e.mjs`. If it cannot be resolved, the run fails with `无法解析 dsh-plugin-e2e（是否已安装？）`.

## Quick start

```bash
# one run of one config
npx dsh-plugin-bench run --config e2e.config.mjs

# 5 runs, JSON output for CI
npx dsh-plugin-bench run --config e2e.config.mjs --runs 5 --json

# with-plugin vs without-plugin, 5 interleaved paired rounds (counters thermal/background drift)
npx dsh-plugin-bench run --config with-plugin.config.mjs \
  --baseline without-plugin.config.mjs --runs 5 --interleaved

# validate paths only, do not run anything
npx dsh-plugin-bench run --config e2e.config.mjs --dry-run
```

Plain-text output:

```text
bench: /abs/path/with-plugin.config.mjs (interleaved)
  main: runs=5 pass=5 fail=0  min=8123 mean=8410.6 trimmed=8380.2 p50=8300 p95=9012 max=9012 sd=342.1 iqr=410 ms
  base: runs=5 pass=5 fail=0  min=7901 mean=8204.2 trimmed=8185.0 p50=8100 p95=8801 max=8801 sd=315.4 iqr=390 ms
  delta: mean=206.4 ms, p95=211 ms（main - base）
  pairedDelta: mean=206.4 trimmed=195.2 p50=200 iqr=110 ms (threshold=780 ms, significant=false)
```

`delta` is always `main - baseline`: positive means the main config is slower.

## Usage / API

### CLI

| Command | What it does |
|---|---|
| `run --config <file>` | Run the given e2e config. `run` is the default subcommand, so `--config …` alone works too |

### Options

| Option | Default | Meaning |
|---|---|---|
| `--config <file>` | `e2e.config.mjs` | e2e config to benchmark. Resolved relative to `cwd`; must exist or exit `1` |
| `--runs <N>` | `1` | How many times to run each config. **Must be a positive integer** — `0`, `-1`, `2.5` and non-numeric all exit `2` |
| `--baseline <file>` | — | Second config to compare against. Existence is validated up front (even under `--dry-run`); missing → exit `1` |
| `--interleaved` | off | Alternate `baseline`/`main` order across rounds (even rounds `base -> main`, odd rounds `main -> base`) when `--baseline` is provided, and compute `pairedDelta` |
| `--json` | off | Print the full result object as JSON instead of the summary lines |
| `--dry-run` | off | Validate `--config` / `--baseline` / `--runs`, print the plan, exit `0` without running anything |
| `--help`, `-h` | — | Print usage and exit `0` |

Both `--runs 5` and `--runs=5` forms are accepted.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Every run passed (main, and baseline when given) |
| `1` | At least one run failed; or config/baseline missing; or `runBench` threw |
| `2` | Usage error: unknown subcommand, extra positional args, unknown option, option missing its value, invalid `--runs` |

### Programmatic API

```js
import { runBench, stats, computePairedDelta } from 'dsh-plugin-bench'

const r = runBench({
  config: 'e2e.config.mjs',
  runs: 5,
  baseline: 'base.config.mjs',
  interleaved: true,
})
```

| Export | Signature | Returns |
|---|---|---|
| `runBench` | `runBench({ config, runs = 1, baseline = null, interleaved = false, timeoutMs = 300000 })` | `{ config, runs, interleaved, main, baseline, pairedDelta?, hostTelemetry, e2eBin }` (see below) |
| `stats` | `stats(times)` | `{ runs, minMs, meanMs, trimmedMeanMs, p50Ms, p95Ms, maxMs, stddevMs, iqrMs }` |
| `computePairedDelta` | `computePairedDelta(mainTimes, baseTimes, { minNoiseFloorMs = 15 } = {})` | `{ pairs, droppedPairs, deltasMs, meanMs, trimmedMeanMs, p50Ms, iqrMs, stddevMs, thresholdMs, significant }` |

Return shape of `runBench`:

| Field | Meaning |
|---|---|
| `config` | Absolute path of the main config |
| `runs` | Requested run count |
| `interleaved` | `true` when `interleaved: true` and `baseline` was given; `false` otherwise |
| `main` | `{ config, runs, pass, fail, stats, results }` for the main config, where `stats` is `{ runs, minMs, meanMs, trimmedMeanMs, p50Ms, p95Ms, maxMs, stddevMs, iqrMs }` and `results` is the per-run array `[{ ms, exitCode, failed, lane }, …]` |
| `baseline` | Same run-record shape plus `deltaMeanMs`, `deltaP95Ms`, and (when interleaved) `pairedDelta`; `null` when no baseline |
| `pairedDelta` | Present only when `interleaved` is `true` (with a baseline): paired `candidate - baseline` delta summary across passed pairs (`{ pairs, droppedPairs, deltasMs, meanMs, trimmedMeanMs, p50Ms, iqrMs, stddevMs, thresholdMs, significant }`) |
| `hostTelemetry` | `{ platform, arch, cpuModel, cpuCores, loadavgBefore, loadavgAfter }` |
| `e2eBin` | Absolute path of the resolved `dsh-plugin-e2e` bin |

`timeoutMs` is per single e2e run (default 5 minutes) and is **not** exposed as a CLI flag — set it through the API if you need a different ceiling.

## How a run is judged

Each iteration spawns `node <e2eBin> run --config <cfg> --json` and times the whole child process. A run counts as **pass** only when both hold:

1. scanning stdout **backwards**, the last line that both starts with `{` and ends with `}` also parses as JSON, and its `failed` field is a **boolean**;
2. that `failed` is `false` **and** the child's exit code is `0`.

A missing or unparsable summary is deliberately treated as **not pass** — "no result" must never read as "passed". That is why a timed-out or crashed e2e process still shows up as `fail`.

## Notes

- This is **end-to-end wall clock**: it really starts an instance (and a browser, for the `browser` lane), so the numbers include process startup, page load and teardown. Use it for trend and regression comparison, not for CPU-level profiling.
- `--baseline` doubles the work: it runs the baseline config the same `--runs` times, so total runs are `2 × runs`.
- Baseline failures count toward the exit code, so a broken baseline cannot silently "prove" an improvement.
- Requires **Node >= 22.15.0** (inherited from `dsh-plugin-e2e`).
- Percentiles use nearest-rank on the sorted sample, so **p95 equals the max whenever `runs < 20`** (and p50 equals the max for `runs < 2`). Treat small-sample p95 as "the slowest run", not as a tail estimate.

## License

MIT
