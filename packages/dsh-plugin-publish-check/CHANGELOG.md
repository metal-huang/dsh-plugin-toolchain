# dsh-plugin-publish-check

## 0.2.2

### Patch Changes

- 3ef080c: - `dsh-plugin-gate-kit`: add reusable quality-gate engine (`validateCommitSubject`, `checkCommitMsgFile`, `runLintGate`, `runDupGate`, `runFormatGate`, `runRatchetTighten`, `readBaseline`, `relPath`) and CLI subcommands for Conventional Commits, ESLint/jscpd/Prettier baseline ratchets, and tightening.
  - `dsh-isolated-env`: split core modules (`safe-fs`, `registry`, `slots`, `process`, `sweep`, `instance`), narrow `rmSync` allowlist to `safe-fs.mjs`, harden symlink/home-removal invariants, and add fault-injection invariant tests.
  - `dsh-plugin-publish-check`: support npm 12 keyed `npm pack --json` output via `extractNpmPackReport`, reject malformed PAX `size` headers in `tar-safe.mjs`, and add `tar-safe` invariant tests.
  - `dsh-plugin-toolchain`: split `graduate-plan.mjs` and `tool-schemas.mjs` out of `graduate.mjs` and `tools.mjs`, and reorganize regression tests by domain.
  - `dsh-plugin-e2e`, `dsh-llm-mock`, `dsh-plugin-compat`, `dsh-plugin-repro`, `dsh-plugin-testkit`, `dsh-session-assert`: resolve lint/formatting debt and fix ESM `.d.ts` re-export (`./browser.js`) for NodeNext type checking.
- 1f9b128: - All 14 packages: align `dshTestedOn` to `["0.2.2-rc.5", "0.2.3-alpha.2", "0.3.0-rc.4", "0.4.0-rc.1"]` after live `@deepseek-ai/dsh@0.4.0-rc.1` verification.
  
  - `dsh-isolated-env`: add actionable Node version diagnostic when `dsh` exits 0 with empty output (`import.meta.main` requirement for DSH 0.3+/0.4+), document `keepHome` `workspace.json` v3 non-downgrade note for `0.4.0-rc.1`, and update `dshTestedOn`.
  - `dsh-plugin-compat`: add `0.4.0-rc.1` to `dshTestedOn` and surface actionable Node version diagnostic when `dsh --version` exits 0 with empty stdout/stderr.
  - `dsh-plugin-e2e`: add explicit `--dsh <path>` CLI override for `run` across lanes (taking precedence over `config.dshCli`) and align `dshTestedOn` with `0.4.0-rc.1`.
  - `dsh-plugin-publish-check`: neutralize `prepare` lifecycle script execution during `--pack` on npm 10 (Node 22), where `pacote/DirFetcher` ignores `--ignore-scripts`, via POSIX no-op `--script-shell` + `--foreground-scripts=false` and zero-script `npm-packlist` / fail-closed fallback on Windows npm < 11.
  - `dsh-plugin-scaffold-kit`: add 3 DSH 0.3/0.4 compliant templates (`host-tool` default, `ui-panel`, `fullstack`) using official `ctx.tools.register` `parameters` + `output: { schema, render }` contract, zero internal UI primitive imports, `--dsw-alias-*` theme tokens, `locale/{en,zh}.json`, `icon.svg`, single English root `README.md` (`docs/README.zh-CN.md`), unified `dsh-e2e.config.mjs`, and passing `node:test` suites.
  - `dsh-plugin-toolchain`: add unified `create`, `graduate` (supporting both DSH 0.4.0 `.dsh-created-plugins/<id>/bundle/` and 0.3.x root layouts with structured `package.json`/`cordis.patch.yml`/`__ModuleLoader__.load` migration and explicit `unresolvedReferences`), isolated one-shot worker `verify` (`V0` static / `V1` unit / `V2` load with official `tools.register` contract validation / `V3` e2e with IPC report transport and `'partial'` status), Workspace Environments API support (`0.4.0-rc.1` `defaultEnvironmentId` + `environments` with `ws.path` fallback), 2 strictly read-only Agent planning tools (`dsh_toolchain_project_plan`, `dsh_toolchain_verify_plan`), and the official Plugins-page UI workbench (`plugins.tab`, `plugins.detail.section`, `plugins.add.actions`) backed by `ToolchainService` and `ctx.connection.fetch.register`.
  - Release note: when versioning/publishing this release, synchronize `dsh-plugin-toolchain`'s dependency lower bound on `dsh-plugin-scaffold-kit` from `^0.1.6` to `^0.2.0` so standalone consumers always pull the 3-template scaffold API (`SCAFFOLD_TEMPLATES`, `DEFAULT_TEMPLATE`, `DEFAULT_SLOT`, `renderTemplate`).
- Updated dependencies [3ef080c]
- Updated dependencies [1f9b128]
  - dsh-plugin-compat@0.2.15

## 0.2.1

### Patch Changes

- 6342b26: Enforce single English root `README.md` per npm package (moving Chinese translations to `docs/zh-CN/`), populate `author`, `homepage`, and `bugs` metadata across all 14 packages, and upgrade `dsh-plugin-publish-check` to reject secondary root READMEs and warn on missing `author` / `README.md`.
- Updated dependencies [6342b26]
  - dsh-plugin-compat@0.2.14

## 0.2.0

### Minor Changes

- a227ba7: - `dsh-plugin-publish-check`: fix `!` negation patterns in `package.json#files`, downgrade `./bin` prefix to warning, pass `--ignore-scripts` in `--pack`, and add zero-execution offline `audit` command (PE/ELF/Mach-O/WASM magic bytes, script executables, level-by-level BFS transitive install-script scan, bundled `node_modules`/`.map` checks).
  - `dsh-plugin-bench`: add interleaved paired A/B execution (`--interleaved`), trimmed mean / stddev / IQR / paired significance stats, and host `loadavg` telemetry.
  - `dsh-plugin-compat`: match `/error:/i` on `stderr` only to avoid YAML config false positives, and add DSH `0.3.0-rc.4` to `dshTestedOn`.
  - `dsh-isolated-env`: preserve/restore owner marker across cleanup retries and protect live-PID temp homes during `sweep()`.

### Patch Changes

- Updated dependencies [a227ba7]
  - dsh-plugin-compat@0.2.13

## 0.1.5

### Patch Changes

- f2b1ab4: Update repository metadata to `metal-huang/dsh-plugin-toolchain`, add task-oriented npm keywords, and add the 13-package toolchain matrix to package READMEs.
- Updated dependencies [f2b1ab4]
  - dsh-plugin-compat@0.2.12

## 0.1.4

### Patch Changes

- b6719e4: client 产物检查改为复用 `dsh-plugin-compat` 的 `clientEntryPath(pkg)`：先按 `exports['./client']` 声明的路径（字符串、由受支持条目组成的数组，以及 `default` / `import` / `require` / `node` 条件对象；其它条件不解析）判定，声明路径存在即通过；声明路径不存在或未声明时可回退根 `client.js`；两者都不存在才报错，detail 指向声明路径。修复真实插件把产物放 `lib/client.js` 时被误报「client.js 缺失」。同时声明 `dsh-plugin-compat` 为运行时依赖，双语 README 的 client 规则同步更新。
- Updated dependencies [e8190af]
  - dsh-plugin-compat@0.2.11

## 0.1.3

### Patch Changes

- 首次通过 Trusted Publishing（OIDC）流水线发布，验证各包的 trusted publisher 配置。
- 新增跨平台 bin 静态检查：JS 命令必须有 `#!/usr/bin/env node` shebang，且 bin 路径不得以 `./` 开头；防「tarball 正常但 POSIX 安装后命令不可执行」与 npm 发布时移除 bin。

## 0.1.2

### Patch Changes

- 203ea77: 发布/CI 修复：13 包 publishConfig 增 `registry: https://registry.npmjs.org/`（避免本机 npmmirror 镜像发布）、补 `engines.dsh`+`dshTestedOn`；`dsh-plugin-publish-check` 识别库/工具包（无 dsh.bundle 不再误报，client 仅按 `./client` 判定）；CI 增自举 e2e job（scaffold→build→e2e）。
- cb032b8: 审查后修复（P0+P1+P2）：isolated-env `stop()` 只删自建临时 home（不再误删调用方传入的 home，数据保护）；publish-check `--pack` 校验 exports/bin/main/types 是否真进 tarball；e2e 补 `--help` 与 config 缺失友好报错、`--json` 人类日志改走 stderr、stdio 车道改用 dsh-session-assert 的帧结构解码、根入口补齐 seedWorkspace/mockPatch、types 接入 exports；compat `runFileChecks` 对库/工具包不再误报 client；diagnose 增加参数校验与非 profile 目录报错；repro toolVersion 读自身版本；publish-check/gate-kit `--help` 退出码统一；changesets fixed 组纳入 ui-actions。

## 0.1.1

### Patch Changes

- f40a972: 修复对抗审查发现：e2e 恢复 `private` 与兼容 subpath 导出（`./instance` 转发 dsh-isolated-env、`./skill` 文件导出）；doctor 声明 `dsh-plugin-compat` 运行时依赖并按包名导入；release 校验子命令（未知命令退出 2）；lockfile 去除 npmmirror resolved URL。
- 2b928ce: 发布准备（审计第 1/3 项，用户选 A 全公开）：13 个包 `private:false` + 补 `repository`（github.com/metal-huang/dsh-devtools，directory=packages/<name>）+ `publishConfig.access=public`。**仅元数据准备，未执行 npm publish。**
- e29156c: 第二轮对抗审查修复：doctor 补 README 与 repository；e2e 的 TS `Lane` 补 `desktop`；release 识别 repository 占位符；compat 参数校验（未知参数退出 2、支持 --help）；各包补包内 LICENSE。
