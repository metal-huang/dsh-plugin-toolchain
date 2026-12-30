# dsh-plugin-gate-kit

[English](../../packages/dsh-plugin-gate-kit/README.md) | 简体中文

DSH 插件仓库的**最小门禁引导**：跨 OS 原生包 **preflight**（「`node_modules` 被另一个系统装过」这个经典坑）+ `init` 把 `gate/preflight.mjs` 铺进仓库。

> 属于 [**dsh-plugin-toolchain**](https://github.com/metal-huang/dsh-plugin-toolchain) —— 面向 DeepSeek Harness（DSH）插件作者的 13 包测试、隔离运行环境、性能基准与质量门禁工具链。

| 阶段 | 工具包 |
|---|---|
| **脚手架与单测** | [dsh-plugin-scaffold-kit](https://www.npmjs.com/package/dsh-plugin-scaffold-kit) · [dsh-plugin-testkit](https://www.npmjs.com/package/dsh-plugin-testkit) |
| **隔离环境与 E2E** | [dsh-plugin-e2e](https://www.npmjs.com/package/dsh-plugin-e2e) · [dsh-isolated-env](https://www.npmjs.com/package/dsh-isolated-env) · [dsh-llm-mock](https://www.npmjs.com/package/dsh-llm-mock) · [dsh-plugin-ui-actions](https://www.npmjs.com/package/dsh-plugin-ui-actions) · [dsh-session-assert](https://www.npmjs.com/package/dsh-session-assert) |
| **基准与诊断** | [dsh-plugin-bench](https://www.npmjs.com/package/dsh-plugin-bench) · [dsh-plugin-compat](https://www.npmjs.com/package/dsh-plugin-compat) · [dsh-plugin-diagnose](https://www.npmjs.com/package/dsh-plugin-diagnose) · [dsh-plugin-repro](https://www.npmjs.com/package/dsh-plugin-repro) |
| **发布与门禁** | [dsh-plugin-publish-check](https://www.npmjs.com/package/dsh-plugin-publish-check) · **dsh-plugin-gate-kit**（当前包） |

## 安装

```bash
npm i -D dsh-plugin-gate-kit
```

## 快速开始

```bash
# 当前 node_modules 对这套系统安全吗？
npx dsh-plugin-gate-kit preflight

# 往仓库里铺 gate/preflight.mjs（幂等）
npx dsh-plugin-gate-kit init --dir .

# preflight + 看门禁组件现状
npx dsh-plugin-gate-kit check --dir .
```

## 用法 / API

### CLI

| 命令 | 作用 |
|---|---|
| `preflight` | 检测属于其他 OS 的原生包。**默认子命令**——不带子命令直接跑就是它 |
| `init` | 写入 `gate/preflight.mjs`（已存在则跳过），并打印接入建议 |
| `check` | 跑 preflight **并**报告已有哪些门禁组件与 `package.json` scripts |

### 选项

| 选项 | 默认值 | 含义 |
|---|---|---|
| `--dir <dir>` | `.` | 要检查 `node_modules` 的目录（`init` 时是 `gate/` 写入的位置）。同时支持 `--dir <dir>` 与 `--dir=<dir>` |
| `--help`、`-h`、`help` | — | 打印用法并退出 `0` |

子命令必须写在**最前面**。`dsh-plugin-gate-kit --dir .` 会被当成 `未知子命令: --dir`（退出 `2`）。

### 退出码

| 码 | 含义 |
|---|---|
| `0` | `preflight` 干净 / `init` 成功 / `check` 未发现平台包问题 |
| `1` | 发现平台原生包问题（`preflight` 与 `check` 都是） |
| `2` | 用法错误：未知子命令 |

### 编程接口

```js
import { checkNative, assertNativePlatform, renderPreflightScript } from 'dsh-plugin-gate-kit'

const problems = checkNative(process.cwd())  // [] 表示干净
assertNativePlatform(process.cwd())          // 有问题时抛错
```

| 导出 | 签名 | 返回 / 行为 |
|---|---|---|
| `checkNative` | `checkNative(dir)` | `{ type, pkg, detail }` 数组；空数组表示干净 |
| `assertNativePlatform` | `assertNativePlatform(dir = process.cwd())` | 有问题时抛 `Error`，逐条列出并带修复提示 |
| `renderPreflightScript` | `renderPreflightScript()` | 返回 `init` 所写入的完整 `gate/preflight.mjs` 源码字符串 |

`type` 取 `'wrong-os'`（别的平台的原生包）或 `'missing-current'`（装了 jscpd 但缺当前平台的原生包）。

## preflight 检测什么

读 `<dir>/node_modules`（含 scoped 包），用这条正则匹配目录名：

```text
(?:@scope/)?<name>-(windows|linux|darwin)-(x64|arm64|ia32)(-|$)
```

| 规则 | 例子 | 记为 |
|---|---|---|
| 属于其他 OS 的原生包 | Windows 上有 `jscpd-linux-x64-gnu` | `wrong-os` |
| 装了 jscpd 但缺 `jscpd-<当前OS>-*` | 有 `jscpd`，没有 `jscpd-windows-*` | `missing-current` |

失败信息会直接给出修复方向：**在当前系统上 `npm ci` 重装**——不要改 `package.json` / `package-lock.json`。Windows 与 WSL 共用同一份 `node_modules` 正是错位来源，因为 npm 会按「谁在装」替换 `optionalDependencies` 里的原生包。

没有 `node_modules` 不算错误——返回空数组。

### `init` 产出什么

`init` 写入 `gate/preflight.mjs`，随后打印两种接入方式：

1. 在 dup 门禁脚本开头：`import { assertNativePlatform } from './preflight.mjs'; assertNativePlatform()`
2. 或在 `package.json` 里：`scripts: { "preflight": "node gate/preflight.mjs" }`

重复跑 `init` 会打印 `已存在：… （跳过）`，不改任何东西。

### `check` 输出

```text
gate check: .
  ✓ preflight: ok
  gate 组件已存在: dup_check.mjs, lint_runner.mjs, format_check.mjs
  package.json 相关 scripts: check, check:fast, lint, format, dup:check
```

它会找 `gate/dup_check.mjs`、`gate/lint_runner.mjs`、`gate/format_check.mjs`，以及名字匹配 `check|dup|lint|format` 的 `package.json` scripts。这只是一份**报告**，不是门禁：缺组件只列出来，不判失败。

## 范围——本包**不做**什么

本包刻意只做**最小**引导。完整四层门禁（四个 Git 钩子 + lint / 重复代码 / 格式三棘轮）**不在本包范围**。`check` 只报告缺哪些组件，既不安装也不强制。门禁方案请按所在项目自备，或把这个脚手架当作方案里的 preflight 环节。

## 注意事项

- `init` 生成的 `gate/preflight.mjs` 由 `renderPreflightScript()` 直接嵌入本包 `src/preflight.mjs` 的完整实现源码，与包导出保持一致：包含 `wrong-os` 与 jscpd `missing-current` 两条规则，且 `checkNative(dir)` 返回 `{ type, pkg, detail }[]` 对象数组。
- 生成脚本的 CLI 入口支持可选位置参数 `node gate/preflight.mjs [dir]`；省略 `[dir]` 时检查 `process.cwd()`（不会自动沿用 `init --dir` 传入的目录）。
- `--dir` 同时支持 `--dir <dir>` 与 `--dir=<dir>` 两种写法（默认 `.`）。
- `init` 永不覆盖已存在的 `gate/preflight.mjs`——想要新副本请先删掉旧文件。
- 要求 **Node >= 22.15.0**（全仓统一基线）。

## License

MIT
