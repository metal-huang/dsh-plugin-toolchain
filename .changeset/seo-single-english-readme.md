---
"dsh-isolated-env": patch
"dsh-llm-mock": patch
"dsh-plugin-bench": patch
"dsh-plugin-compat": patch
"dsh-plugin-diagnose": patch
"dsh-plugin-e2e": patch
"dsh-plugin-gate-kit": patch
"dsh-plugin-publish-check": patch
"dsh-plugin-repro": patch
"dsh-plugin-scaffold-kit": patch
"dsh-plugin-testkit": patch
"dsh-plugin-toolchain": patch
"dsh-plugin-ui-actions": patch
"dsh-session-assert": patch
---

Enforce single English root `README.md` per npm package (moving Chinese translations to `docs/zh-CN/`), populate `author`, `homepage`, and `bugs` metadata across all 14 packages, and upgrade `dsh-plugin-publish-check` to reject secondary root READMEs and warn on missing `author` / `README.md`.
