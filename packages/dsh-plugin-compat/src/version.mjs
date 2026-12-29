// 版本探测 + 安全调用 dsh CLI（跨平台：Windows 的 .cmd 需 shell）。
import { spawnSync } from 'node:child_process'

/** 把一组参数拼成可 `shell:true` 执行的命令行。**始终**给 exe 与每个参数加引号，避免 `&|;>` 等被 shell 解释（命令注入）。 */
export function buildCmdline(dshCli, args) {
  const q = (s) => '"' + String(s).replace(/"/g, '\\"') + '"'
  return [q(dshCli), ...args.map(q)].join(' ')
}

/** 跑 dsh CLI，返回 {status, stdout, stderr, error}。始终经 shell，避开 .cmd/.sh 直 spawn 问题。 */
export function runDsh(dshCli, args, { env, cwd } = {}) {
  const cmdline = buildCmdline(dshCli, args)
  const r = spawnSync(cmdline, {
    encoding: 'utf8',
    shell: true,
    env: { ...process.env, ...(env || {}) },
    cwd,
    timeout: 120000,
  })
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error }
}

export const SILENT_EMPTY_EXIT_HINT =
  'dsh CLI 退出码 0 但无输出——DSH 0.3+/0.4+ 依赖 import.meta.main（要求 Node ^24.22.3 || >=26.13.1），当前 Node 版本过低会静默退出，请升级 Node'

/** 探测 DSH 版本（首行）。 */
export function detectVersion(dshCli) {
  const r = runDsh(dshCli, ['--version'])
  const stdoutTrim = (r.stdout || '').trim()
  const stderrTrim = (r.stderr || '').trim()
  const first = stdoutTrim.split('\n')[0] || ''
  const silentEmptyExit = !r.error && r.status === 0 && !stdoutTrim && !stderrTrim
  return {
    dshCli,
    version: first,
    ok: r.status === 0 && !!first,
    firstStderrLine: stderrTrim.split('\n')[0] || (silentEmptyExit ? SILENT_EMPTY_EXIT_HINT : ''),
    ...(silentEmptyExit ? { hint: SILENT_EMPTY_EXIT_HINT } : {}),
  }
}
