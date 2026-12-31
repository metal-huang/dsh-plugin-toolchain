// @ts-check
// 隔离 DSH 实例编排：profile 创建、插件接线、mock patch 注入、启动等待与 stop 清理。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { realpathSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertFetchAllowedPort } from 'dsh-llm-mock'
import {
  assertSafeHome,
  createTempHome,
  removeTempLink,
  safeRemoveHome,
  shouldRemoveHome,
} from './safe-fs.mjs'
import { acquireSlot, updateSlotHome } from './slots.mjs'
import { registerUserHome } from './registry.mjs'
import {
  activeChildren,
  cleanupAfterChild,
  freePort,
  killChild,
  run,
  spawnCmd,
  throwStartFailure,
} from './process.mjs'

/** 默认安装版 dsh CLI；可用 DSH_CLI 覆盖。不内置任何机器绝对路径。 */
export const DEFAULT_DSH_CLI =
  process.env.DSH_CLI || (process.platform === 'win32' ? 'dsh.cmd' : 'dsh')

const SILENT_EMPTY_EXIT_HINT =
  'dsh CLI 退出码 0 但无输出——可能原因包括当前 Node 版本未满足 DSH engines.node（^24.22.3 || >=26.13.1）或运行时缺少 import.meta.main 支持（Node 22.18.0+ / 24.2.0+），请核对 Node 版本与 DSH CLI 路径'

function baseEnv(dshHome) {
  return {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: join(dshHome, '.agents'),
    DSH_TELEMETRY_DISABLED: '1',
    MOCK_KEY: 'dummy',
  }
}

function formatSilentEmptyExitDetail(dshCli) {
  return `${SILENT_EMPTY_EXIT_HINT}（当前 CLI: ${dshCli}，Node: ${process.version}）`
}

function describeVersionProbe(ver) {
  if (!ver) return '--version 探测失败'
  if (ver.timedOut) return '--version 探测超时(5000ms)'
  const out =
    String(ver.out || '')
      .trim()
      .slice(0, 400) || '(空)'
  return `--version 探测: code=${ver.code}，输出=${out}`
}

/** 给隔离 home seed 一个默认工作区 —— fresh home 无工作区会导致输入框禁用("Choose a workspace to start")。 */
export async function seedWorkspace(home) {
  const dir = join(home, 'storages')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'workspace.json')
  if (await readFile(file, 'utf8').catch(() => null)) return
  const wsPath = join(home, 'work')
  await mkdir(wsPath, { recursive: true })
  const id = randomUUID()
  const now = new Date().toISOString()
  const data = {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      workspaceIds: [id],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      defaultWorkspaceId: id,
    },
    tables: {
      workspaces: {
        [id]: {
          path: wsPath,
          title: 'e2e-workspace',
          sessionIds: [],
          createdAt: now,
          updatedAt: now,
        },
      },
    },
  }
  await writeFile(file, JSON.stringify(data, null, 2))
}

/** 生成 mock provider 的 cordis patch（baseURL 可指向自带 mock server 或占位）。 */
export function mockPatch(baseURL) {
  return `# devbox 专用：给隔离实例一个 mock 模型（baseURL 指向自带 mock server 或占位）。
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      mock:
        displayName: Mock
        apiKeyEnv: MOCK_KEY
        api: openai-completions
        baseURL: ${baseURL}
        models:
          - id: mock/echo
            name: Mock Echo
            contextWindow: 128000
            maxTokens: 4096
            input: [text]
- id: agent-default-model
  config:
    provider: mock
    model: mock/echo
`
}

async function linkPlugin(profDir, pluginDir) {
  const pkg = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'))
  const name = pkg.name
  const real = realpathSync(pluginDir)
  const linkPath = join(profDir, 'node_modules', ...name.split('/'))
  await mkdir(dirname(linkPath), { recursive: true })
  await removeTempLink(linkPath, profDir)
  symlinkSync(real, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

  const pjPath = join(profDir, 'package.json')
  const pj = JSON.parse(await readFile(pjPath, 'utf8'))
  pj.dependencies = pj.dependencies || {}
  pj.dependencies[name] = 'link:' + real.split('\\').join('/')
  pj.dsh = pj.dsh || { profile: { bundles: [] } }
  pj.dsh.profile = pj.dsh.profile || { bundles: [] }
  const bundles = (pj.dsh.profile.bundles = pj.dsh.profile.bundles || [])
  if (!bundles.includes(name)) bundles.push(name)
  await writeFile(pjPath, JSON.stringify(pj, null, 2))
  return name
}

async function ensureProfileCreated(profDir, made, { dshCli, env, dshHome }) {
  if (made.code !== 0) {
    const raw = String(made.out || '').trim()
    const hint =
      `\n可能原因：① 未安装 DSH 运行时；② DSH_CLI 未设置或指向了不存在的路径。\n` +
      `当前使用的 dsh CLI: ${dshCli}\n` +
      `请安装 DSH 后设置环境变量 DSH_CLI 指向它（Windows 桌面版通常在 ...\\resources\\runtime\\cli\\bin\\dsh.cmd）。`
    throw new Error(`创建 profile 失败(code=${made.code}):\n${raw.slice(-2000)}${hint}`)
  }
  const created = await readFile(join(profDir, 'package.json'), 'utf8').catch(() => null)
  if (created !== null) return
  const raw = String(made.out || '').trim()
  if (!raw) {
    const ver = await run(dshCli, ['--version'], { env, cwd: dshHome, timeoutMs: 5000 }).catch(
      () => null,
    )
    if (ver && !ver.timedOut && ver.code === 0 && !String(ver.out || '').trim()) {
      throw new Error(`创建 profile 失败：${formatSilentEmptyExitDetail(dshCli)}`)
    }
    throw new Error(
      `创建 profile 失败：dsh 退出码 0 但未生成 ${join(profDir, 'package.json')}（${describeVersionProbe(ver)}）`,
    )
  }
  throw new Error(
    `创建 profile 失败：dsh 退出码 0 但未生成 ${join(profDir, 'package.json')}:\n${raw.slice(-2000)}`,
  )
}

/**
 * @param {any} opts
 * @returns {Promise<{url:string, dshHome:string, port:number, stop:()=>Promise<any>, log:()=>string}>}
 */
export async function startInstance(opts) {
  assertFetchAllowedPort(opts.port)
  const pluginDir = opts.plugin
  const dshCli = opts.dshCli || DEFAULT_DSH_CLI
  const profileName = opts.profileName || 'e2e'
  const ownHome = !opts.home
  if (opts.home) {
    assertSafeHome(opts.home)
    await registerUserHome(opts.home)
  }
  const releaseSlot = await acquireSlot({
    slots: opts.maxParallel,
    timeoutMs: opts.slotTimeoutMs,
    home: opts.home || null,
  })
  let slotReleased = false
  const release = async () => {
    if (slotReleased) return
    slotReleased = true
    await releaseSlot()
  }
  let dshHome
  try {
    dshHome = opts.home || (await createTempHome('web'))
    await updateSlotHome(releaseSlot, dshHome)
  } catch (e) {
    await release()
    throw e
  }
  const cleanupHome = async () => {
    if (opts.keepHome) await registerUserHome(dshHome)
    if (shouldRemoveHome({ ownHome, keepHome: opts.keepHome })) {
      await safeRemoveHome(dshHome, { reason: 'instance-cleanup' })
    }
  }

  let port
  try {
    await mkdir(dshHome, { recursive: true })
    await seedWorkspace(dshHome)
    const env = baseEnv(dshHome)
    const profDir = join(dshHome, 'profiles', profileName)

    const profPkg = await readFile(join(profDir, 'package.json'), 'utf8').catch(() => null)
    if (profPkg === null) {
      const made = await run(
        dshCli,
        ['--profile', profileName, '--from-default-profile', 'web', '--dump-config'],
        { env, cwd: dshHome },
      )
      await ensureProfileCreated(profDir, made, { dshCli, env, dshHome })
    }

    await linkPlugin(profDir, pluginDir)

    const patch =
      mockPatch(opts.mockBaseURL ?? 'http://127.0.0.1:9/v1') +
      (opts.extraPatch ? '\n' + opts.extraPatch + '\n' : '')
    await writeFile(join(profDir, 'cordis.patch.yml'), patch)

    port = opts.port || (await freePort())
  } catch (e) {
    await throwStartFailure(e, cleanupHome, release)
  }

  const env = baseEnv(dshHome)
  const child = spawnCmd(dshCli, ['--profile', profileName, '--no-open', '--port', String(port)], {
    env,
    cwd: dshHome,
    detached: process.platform !== 'win32',
  })
  activeChildren.set(child, { home: dshHome, own: ownHome, keepHome: Boolean(opts.keepHome) })
  let log = ''
  let url
  try {
    url = await new Promise((resolve, reject) => {
      let done = false
      const timer = setTimeout(() => {
        done = true
        reject(new Error(`dsh web 未就绪(${opts.timeoutMs || 90000}ms):\n${log.slice(-3000)}`))
      }, opts.timeoutMs || 90000)
      const on = (d) => {
        log += String(d)
        const m = /dsh web:\s*(http:\/\/\S+)/.exec(log)
        if (!done && m) {
          done = true
          clearTimeout(timer)
          resolve(m[1])
        }
      }
      child.stdout?.on('data', on)
      child.stderr?.on('data', on)
      child.once('error', (e) => {
        if (!done) {
          done = true
          clearTimeout(timer)
          reject(e)
        }
      })
      child.once('exit', (code) => {
        if (!done) {
          done = true
          clearTimeout(timer)
          const extra = code === 0 && !log.trim() ? `\n${formatSilentEmptyExitDetail(dshCli)}` : ''
          reject(new Error(`dsh web 提前退出(${code}):\n${log.slice(-3000)}${extra}`))
        }
      })
    })
  } catch (e) {
    activeChildren.delete(child)
    await killChild(child)
    await throwStartFailure(
      e,
      () => cleanupAfterChild(child, dshHome, ownHome, opts.keepHome),
      release,
    )
  }

  const stop = async () => {
    activeChildren.delete(child)
    await killChild(child)
    let cleanup
    try {
      cleanup = await cleanupAfterChild(child, dshHome, ownHome, opts.keepHome)
    } finally {
      await release()
    }
    return cleanup
  }

  return { url, dshHome, port, stop, log: () => log }
}
