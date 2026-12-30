# dsh-plugin-publish-check

[English](../../packages/dsh-plugin-publish-check/README.md) | 简体中文

插件包的发布体检：查元数据、查入口目标是否真实存在，并在 `--pack` 下查这些入口**是否真进了 tarball**。

> 属于 [**dsh-plugin-toolchain**](https://github.com/metal-huang/dsh-plugin-toolchain) —— 面向 DeepSeek Harness（DSH）插件作者的 13 包测试、隔离运行环境、性能基准与质量门禁工具链。

| 阶段 | 工具包 |
|---|---|
| **脚手架与单测** | [dsh-plugin-scaffold-kit](https://www.npmjs.com/package/dsh-plugin-scaffold-kit) · [dsh-plugin-testkit](https://www.npmjs.com/package/dsh-plugin-testkit) |
| **隔离环境与 E2E** | [dsh-plugin-e2e](https://www.npmjs.com/package/dsh-plugin-e2e) · [dsh-isolated-env](https://www.npmjs.com/package/dsh-isolated-env) · [dsh-llm-mock](https://www.npmjs.com/package/dsh-llm-mock) · [dsh-plugin-ui-actions](https://www.npmjs.com/package/dsh-plugin-ui-actions) · [dsh-session-assert](https://www.npmjs.com/package/dsh-session-assert) |
| **基准与诊断** | [dsh-plugin-bench](https://www.npmjs.com/package/dsh-plugin-bench) · [dsh-plugin-compat](https://www.npmjs.com/package/dsh-plugin-compat) · [dsh-plugin-diagnose](https://www.npmjs.com/package/dsh-plugin-diagnose) · [dsh-plugin-repro](https://www.npmjs.com/package/dsh-plugin-repro) |
| **发布与门禁** | **dsh-plugin-publish-check**（当前包） · [dsh-plugin-gate-kit](https://www.npmjs.com/package/dsh-plugin-gate-kit) |

## 安装

```bash
npm i -D dsh-plugin-publish-check
```

## 快速开始

```bash
# 人读
npx dsh-plugin-publish-check check --dir packages/my-plugin

# 机读
npx dsh-plugin-publish-check check --dir packages/my-plugin --json

# 额外校验 npm tarball 里真的有入口文件
npx dsh-plugin-publish-check check --dir packages/my-plugin --pack
```

输出示例：

```text
release check: packages/my-plugin
  ✓ name  my-plugin
  ✓ version  0.1.0
  ✓ private  不是 private
  ✓ license  MIT
  ✓ repository  git+https://github.com/you/repo.git
  ✓ description
  ✓ main  ./index.js
  ✓ exports/./client  ./client.js
  ✓ files: index.js
  ✓ dsh.bundle
  ✓ dsh.bundle.patch  ./cordis.patch.yml
  ✓ client 产物 client.js
  ✓ 运行时 dependencies  无
  ✓ npm pack --dry-run  可打包，6 个文件
  ✓ tarball 含入口文件  exports/bin/main/types 均被打包

=== ✓ 通过 ===
```

每行一项检查：`✓` 通过、`⚠` 警告、`✗` 错误。错误行会带 `→ fix` 修复建议。

## 用法 / API

### CLI

| 命令 | 作用 |
|---|---|
| `check --dir <dir> [--json] [--pack]` | 对 `<dir>` 跑发布契约与离线安全体检 |
| `audit <npm-spec \| --dir <dir>> [--deps-tree] [--json] [--registry <url>]` | 零执行离线安全与发布验货（支持远程 npm 包或本地目录，可选递归传递依赖安装钩子扫描） |

必须提供子命令（`check` 或 `audit`）——省略或传未知子命令都会退出 `2`。

### 选项

| 选项 | 默认值 | 含义 |
|---|---|---|
| `--dir <dir>` | `.`（`check`）/ 无（`audit`） | 要检查的包目录。同时支持 `--dir <dir>` 与 `--dir=<dir>`；缺值退出 `2` |
| `--json` | 关 | 布尔开关；打印完整 JSON 报告（`check` 为 `{ dir, checks, errors, warnings, security }`，`audit` 为 `{ mode, ..., publish, security, transitiveInstallScripts }`） |
| `--pack` | 关 | 布尔开关（`check`）；额外跑 `npm pack --dry-run --json`，校验入口目标是否真进了 tarball |
| `--deps-tree` | 关 | 布尔开关（`audit`）；通过 npm registry 元数据递归扫描传递依赖的安装钩子（零执行） |
| `--registry <url>` | `https://registry.npmjs.org` | `audit` 使用的 registry 基址（支持 `--registry <url>` 与 `--registry=<url>`） |
| `--help`、`-h` | — | 打印用法并退出 `0` |

### 退出码

| 码 | 含义 |
|---|---|
| `0` | 无错误（允许有警告） |
| `1` | 至少一个错误，或 `audit` 执行失败 |
| `2` | 用法错误：缺/未知子命令、`--dir` 缺值、或 `audit` 未提供 `<npm-spec>` / `--dir` |

### 编程接口

```js
import {
  checkPublish,
  auditNpmPackage,
  inspectPackageSecurity,
  inspectTransitiveInstallScripts,
  entriesMissingFromTarball,
  expandGlob,
} from 'dsh-plugin-publish-check'

const r = checkPublish('packages/my-plugin', { pack: true, security: true })
```

| 导出 | 签名 | 返回 |
|---|---|---|
| `checkPublish` | `checkPublish(dir, { pack = false, security = true, isExtractedTarball = false } = {})` | `{ dir, checks, errors, warnings, security }`（`security: false` 或缺少 `package.json` 时 `security` 为 `null`） |
| `auditNpmPackage` | `auditNpmPackage(spec, { registryUrl?, checkDepsTree?, timeoutMs?, fetchImpl? } = {})` | 零执行远程 npm tarball 离线验货报告（含 `publish`、`security`、`transitiveInstallScripts` 等） |
| `inspectPackageSecurity` | `inspectPackageSecurity(dir, { isExtractedTarball = false, packedPaths = null } = {})` | 离线安全报告（二进制魔数、改后缀伪装二进制、wasm、可执行脚本、安装钩子、`node_modules` 夹带与风险等级） |
| `inspectTransitiveInstallScripts` | `inspectTransitiveInstallScripts(pkg, { registryUrl?, maxDepth?, maxPackages?, concurrency?, timeoutMs?, fetchImpl? } = {})` | 经由 registry packument 递归静态扫描传递依赖安装钩子 |
| `inspectFileMagic` | `inspectFileMagic(filePath)` | 按魔数识别二进制 / 脚本 / wasm 类型 |
| `extractTarballSafe` | `extractTarballSafe(tgzBuf, destDir)` | 纯 Node 安全解包 `.tgz`（防护路径穿越与符号链接） |
| `parseNpmSpec` | `parseNpmSpec(spec)` | 解析 `<name>[@<range-or-tag>]` |
| `resolveVersionFromPackument` | `resolveVersionFromPackument(packument, rangeOrTag)` | 从 npm packument 解析目标版本元数据 |
| `satisfiesSemver` | `satisfiesSemver(version, range)` | 轻量 semver 范围匹配 |
| `entriesMissingFromTarball` | `entriesMissingFromTarball(targets, packedPaths, dir?)` | `[[label, missingPath], …]` |
| `expandGlob` | `expandGlob(dir, pattern)` | 匹配该模式的相对路径（正斜杠） |
| `findSecondaryRootReadmes` | `findSecondaryRootReadmes(names)` | 识别包根副 README 文件名（如 `README.zh-CN.md`） |
| `binEntries` | `binEntries(pkg)` | 归一化 `[name, path]` 形式的 `bin` 条目 |
| `checkBinContracts` | `checkBinContracts(dir, pkg, add)` | 校验跨平台 `bin` 路径与 shebang 契约 |

另导出常量：`DEFAULT_NPM_REGISTRY`、`HIGH_RISK_NATIVE_DEPS`、`MEDIUM_RISK_EXACT_DEPS`、`MEDIUM_RISK_PREFIX_DEPS`。

`checks` 是 `{ status, name, detail, fix }` 数组，`status` 取 `'ok' | 'warn' | 'error'`。`errors` / `warnings` 里只有检查项的**名字**。

## 检查哪些东西

### package.json 元数据

| 检查 | 结果 |
|---|---|
| `name` | 缺失即错误 |
| `version` | 缺失即错误；恰好是 `0.0.0` 记**警告** |
| `private` | 为 `true` 即错误（npm 拒绝发布） |
| `license` | 有 `license` 字段**或**有 `LICENSE` / `LICENSE.md` / `LICENSE.txt` 文件即通过；否则警告 |
| `repository` | 缺失记警告；**仍是占位符**（`<…>`、`your-org`、`example.com`）也记警告 |
| `description` | 缺失记警告 |

### 入口目标是否真实存在

会收集这些字段并逐个在磁盘上解析：

- `main`（字符串）
- `types`（字符串）
- `bin`——字符串形式，或对象形式的每一个值
- `exports`——递归遍历，只收「目标像源文件」（`*.js`、`*.mjs`、`*.cjs`、`*.json`、`*.d.ts`、`*.ts`）或含 `*` 的字符串值

字面路径：存在即通过，不存在记**错误**。通配路径：在目录下展开，有匹配则通过并报匹配数，**一个都匹配不到记错误**（`检查 glob 路径 / 先 build`）。

### `bin` 的跨平台执行契约

对每个 `.js` / `.mjs` / `.cjs` 命令目标，额外做两项零网络检查，违反即**错误**：

- 路径**不能以 `./` 开头**——npm 可能把 `./bin/x.mjs` 判为 invalid，并在发布时移除这个命令；
- 首行必须恰好是 `#!/usr/bin/env node`——POSIX 下 `npx` 会直接执行 bin 软链，没有 shebang 的 JavaScript 文件会被当成 shell 脚本。

这两项专门补「文件存在、tarball 也正常，但装到 Linux/macOS 后命令仍不能跑」的盲区。

### `files` 条目

每个非通配条目都必须在磁盘上存在；不存在记**警告**（删掉该条或补上目录）。通配条目在这一步跳过。

### DSH bundle

| 检查 | 结果 |
|---|---|
| 有 `dsh.bundle` | 通过；该包按 DSH 插件对待 |
| `dsh.bundle.patch` | 若是字符串，文件必须存在，否则错误 |
| client 产物 | 若设了 `dsh.client` 或 `exports['./client']`：产物位于 `exports['./client']` 声明的路径即通过；支持字符串、由受支持条目组成的数组，以及 `default` / `import` / `require` / `node` 条件对象，其它条件不解析；否则回退根 `client.js`（声明路径缺失或未声明路径都会回退）；两者都不存在才报错（`UI 不显示`），detail 指向声明路径（或 `client.js`） |

**没有 `dsh.bundle` 表示「库/工具包」，不是「插件坏了」。** 这种情况跳过 bundle 相关检查，改记一行 `包类型 非 DSH 插件包` 的通过项——不误报。

### 运行时依赖

- 插件包（有 `dsh.bundle`）带任何 `dependencies`：记**警告**——确认可安装，或改为构建时 bundle。
- 库/工具包：有依赖按正常处理。

### `--pack`：tarball 里到底有没有入口文件

这一项专抓真实发布盲区：磁盘上一切看起来都对，但 `files` 悄悄把入口排除在外，发出去的包直接用不了。

带 `--pack` 时，工具在包目录跑 `npm pack --dry-run --json`，然后：

1. 报打包是否成功、产出几个文件；
2. 把收集到的 `main` / `types` / `bin` / `exports` 目标与打包文件清单比对，**通配 exports 先展开成具体文件**；
3. 每个缺失目标单独记一条**错误**（`tarball 缺少 <label>`），提示把文件纳入 `files` 或修正入口字段。

例子——`files: ["dist/"]`，而 `main` 指向 `src/index.mjs`：

```text
  ✓ main  ./src/index.mjs
  ✓ npm pack --dry-run  可打包，4 个文件
  ✗ tarball 缺少 main  src/index.mjs   → 把该文件纳入 files（或修正 exports/bin/main/types）
  ✗ tarball 缺少 exports/.  src/index.mjs   → …
```

不带 `--pack` 时这个缺陷完全看不见。CI 里发布前建议一律带 `--pack`。

## 注意事项

- `--pack` 需要 `PATH` 上有可用的 `npm`；检查通过 `shell: true` 调外部命令。
- `--pack` 只做 **dry run**——不往 registry 写任何东西，也不留下 tarball。
- `--dir` 同时支持 `--dir <dir>` 与 `--dir=<dir>`（缺值退出 `2`）；`--pack`、`--json`、`--deps-tree` 均为布尔开关（`args.includes(...)`）。
- 警告永远不会让构建失败。需要严格门禁时，用 API 判 `errors.length`，或解析 `--json`。
- 没有 `package.json` 时只报一条 `package.json` 错误并提前结束。

## License

MIT
