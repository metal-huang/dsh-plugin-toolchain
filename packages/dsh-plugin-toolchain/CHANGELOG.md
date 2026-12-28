# dsh-plugin-toolchain

## 0.1.1

### Patch Changes

- 6342b26: Enforce single English root `README.md` per npm package (moving Chinese translations to `docs/zh-CN/`), populate `author`, `homepage`, and `bugs` metadata across all 14 packages, and upgrade `dsh-plugin-publish-check` to reject secondary root READMEs and warn on missing `author` / `README.md`.
- Updated dependencies [6342b26]
  - dsh-plugin-compat@0.2.14
  - dsh-plugin-diagnose@0.2.14
  - dsh-plugin-gate-kit@0.1.6
  - dsh-plugin-publish-check@0.2.1
  - dsh-plugin-repro@0.2.1
