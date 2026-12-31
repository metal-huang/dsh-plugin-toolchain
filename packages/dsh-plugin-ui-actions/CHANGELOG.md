# dsh-plugin-ui-actions

## 0.2.16

### Patch Changes

- 1f9b128: - All 14 packages: align `dshTestedOn` to `["0.2.2-rc.5", "0.2.3-alpha.2", "0.3.0-rc.4", "0.4.0-rc.1"]` after live `@deepseek-ai/dsh@0.4.0-rc.1` verification.
  
  - `dsh-isolated-env`: add actionable Node version diagnostic when `dsh` exits 0 with empty output (`import.meta.main` requirement for DSH 0.3+/0.4+), document `keepHome` `workspace.json` v3 non-downgrade note for `0.4.0-rc.1`, and update `dshTestedOn`.
  - `dsh-plugin-compat`: add `0.4.0-rc.1` to `dshTestedOn` and surface actionable Node version diagnostic when `dsh --version` exits 0 with empty stdout/stderr.
  - `dsh-plugin-e2e`: add explicit `--dsh <path>` CLI override for `run` across lanes (taking precedence over `config.dshCli`) and align `dshTestedOn` with `0.4.0-rc.1`.
  - `dsh-plugin-publish-check`: neutralize `prepare` lifecycle script execution during `--pack` on npm 10 (Node 22), where `pacote/DirFetcher` ignores `--ignore-scripts`, via POSIX no-op `--script-shell` + `--foreground-scripts=false` and zero-script `npm-packlist` / fail-closed fallback on Windows npm < 11.
  - `dsh-plugin-scaffold-kit`: add 3 DSH 0.3/0.4 compliant templates (`host-tool` default, `ui-panel`, `fullstack`) using official `ctx.tools.register` `parameters` + `output: { schema, render }` contract, zero internal UI primitive imports, `--dsw-alias-*` theme tokens, `locale/{en,zh}.json`, `icon.svg`, single English root `README.md` (`docs/README.zh-CN.md`), unified `dsh-e2e.config.mjs`, and passing `node:test` suites.
  - `dsh-plugin-toolchain`: add unified `create`, `graduate` (supporting both DSH 0.4.0 `.dsh-created-plugins/<id>/bundle/` and 0.3.x root layouts with structured `package.json`/`cordis.patch.yml`/`__ModuleLoader__.load` migration and explicit `unresolvedReferences`), isolated one-shot worker `verify` (`V0` static / `V1` unit / `V2` load with official `tools.register` contract validation / `V3` e2e with IPC report transport and `'partial'` status), Workspace Environments API support (`0.4.0-rc.1` `defaultEnvironmentId` + `environments` with `ws.path` fallback), 2 strictly read-only Agent planning tools (`dsh_toolchain_project_plan`, `dsh_toolchain_verify_plan`), and the official Plugins-page UI workbench (`plugins.tab`, `plugins.detail.section`, `plugins.add.actions`) backed by `ToolchainService` and `ctx.connection.fetch.register`.
  - Release note: when versioning/publishing this release, synchronize `dsh-plugin-toolchain`'s dependency lower bound on `dsh-plugin-scaffold-kit` from `^0.1.6` to `^0.2.0` so standalone consumers always pull the 3-template scaffold API (`SCAFFOLD_TEMPLATES`, `DEFAULT_TEMPLATE`, `DEFAULT_SLOT`, `renderTemplate`).

## 0.2.15

### Patch Changes

- 6342b26: Enforce single English root `README.md` per npm package (moving Chinese translations to `docs/zh-CN/`), populate `author`, `homepage`, and `bugs` metadata across all 14 packages, and upgrade `dsh-plugin-publish-check` to reject secondary root READMEs and warn on missing `author` / `README.md`.

## 0.2.14

No changes in this release.

## 0.2.13

### Patch Changes

- f2b1ab4: Update repository metadata to `metal-huang/dsh-plugin-toolchain`, add task-oriented npm keywords, and add the 13-package toolchain matrix to package READMEs.

## 0.2.12

No changes in this release.

## 0.2.11

No changes in this release.

## 0.2.10

No changes in this release.

## 0.2.9

No changes in this release.

## 0.2.8

No changes in this release.

## 0.2.7

No changes in this release.

## 0.2.6

No changes in this release.

## 0.2.5

No changes in this release.

## 0.2.4

No changes in this release.

## 0.2.3

No changes in this release.

## 0.2.2

No changes in this release.

## 0.2.1

No changes in this release.

## 0.2.0

No changes in this release.

## 0.1.4

No changes in this release.

## 0.1.3

No changes in this release.

## 0.1.2

### Patch Changes

- 203ea77: 发布/CI 修复：13 包 publishConfig 增 `registry: https://registry.npmjs.org/`（避免本机 npmmirror 镜像发布）、补 `engines.dsh`+`dshTestedOn`；`dsh-plugin-publish-check` 识别库/工具包（无 dsh.bundle 不再误报，client 仅按 `./client` 判定）；CI 增自举 e2e job（scaffold→build→e2e）。

## 0.1.1

### Patch Changes

- 2b928ce: 发布准备（审计第 1/3 项，用户选 A 全公开）：13 个包 `private:false` + 补 `repository`（github.com/metal-huang/dsh-devtools，directory=packages/<name>）+ `publishConfig.access=public`。**仅元数据准备，未执行 npm publish。**
- 1bdfcd8: ui-kit 抽取收尾（审查 B 的 P2 清理）：e2e 移除迁移后冗余的 pngjs/pixelmatch 依赖（仅 ui-kit 用），ui-kit 删除未被调用的 sha256 死代码与 createHash import。
- 4a4e257: 抽离 dsh-plugin-ui-actions（DSH UI 自动化动作库，从 dsh-plugin-e2e/src/browser.mjs 移出）；e2e/browser 改为转发 dsh-plugin-ui-actions（向后兼容），e2e 增加依赖。
