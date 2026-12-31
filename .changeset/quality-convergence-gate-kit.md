---
'dsh-plugin-gate-kit': minor
'dsh-isolated-env': patch
'dsh-llm-mock': patch
'dsh-plugin-compat': patch
'dsh-plugin-e2e': patch
'dsh-plugin-publish-check': patch
'dsh-plugin-repro': patch
'dsh-plugin-testkit': patch
'dsh-plugin-toolchain': patch
'dsh-session-assert': patch
---

- `dsh-plugin-gate-kit`: add reusable quality-gate engine (`validateCommitSubject`, `checkCommitMsgFile`, `runLintGate`, `runDupGate`, `runFormatGate`, `runRatchetTighten`, `readBaseline`, `relPath`) and CLI subcommands for Conventional Commits, ESLint/jscpd/Prettier baseline ratchets, and tightening.
- `dsh-isolated-env`: split core modules (`safe-fs`, `registry`, `slots`, `process`, `sweep`, `instance`), narrow `rmSync` allowlist to `safe-fs.mjs`, harden symlink/home-removal invariants, and add fault-injection invariant tests.
- `dsh-plugin-publish-check`: support npm 12 keyed `npm pack --json` output via `extractNpmPackReport`, reject malformed PAX `size` headers in `tar-safe.mjs`, and add `tar-safe` invariant tests.
- `dsh-plugin-toolchain`: split `graduate-plan.mjs` and `tool-schemas.mjs` out of `graduate.mjs` and `tools.mjs`, and reorganize regression tests by domain.
- `dsh-plugin-e2e`, `dsh-llm-mock`, `dsh-plugin-compat`, `dsh-plugin-repro`, `dsh-plugin-testkit`, `dsh-session-assert`: resolve lint/formatting debt and fix ESM `.d.ts` re-export (`./browser.js`) for NodeNext type checking.
