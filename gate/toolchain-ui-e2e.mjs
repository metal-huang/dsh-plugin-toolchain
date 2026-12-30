// 工具链自身 Plugins 页 UI E2E（默认零 allowedWorkspaces 覆盖）：
// 实证 0.4.0 Workspace Environments API 自动发现授权工作区（workspaces.length >= 1）、
// Plugins 页「Plugin Tools / 体检与开发」标签页 + Preview Plan 联调、plugins.detail.section 渲染、
// 以及 0 pageErrors / 0 consoleErrors / 0 httpErrors。
// 同时支持作为 dsh-plugin-e2e spec（default 导出）与独立命令行入口运行。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createTempHome, safeRemoveHome } from 'dsh-isolated-env'
import { ROOT } from './lib.mjs'

const TAB_LABEL_RE = /Plugin Tools|体检与开发/i
const PLUGINS_NAV_RE = /^(?:Plugins|插件)$/i
const INSTALLED_TAB_RE = /Installed|已安装/i

async function tryClickFirst(locator, timeout = 3000) {
  try {
    const first = locator.first()
    if ((await first.count()) === 0) return false
    await first.waitFor({ state: 'visible', timeout })
    await first.click({ timeout })
    return true
  } catch {
    return false
  }
}

async function openPluginsPage(page) {
  const alreadyVisible = await page
    .getByText(TAB_LABEL_RE)
    .first()
    .isVisible()
    .catch(() => false)
  if (alreadyVisible) return

  const candidates = [
    page.getByRole('link', { name: PLUGINS_NAV_RE }),
    page.getByRole('button', { name: PLUGINS_NAV_RE }),
    page.locator(
      'button[title*="Plugins" i], button[title*="插件"], button[aria-label*="Plugins" i], button[aria-label*="插件"], a[aria-label*="Plugins" i], a[aria-label*="插件"]',
    ),
    page.locator('nav a, nav button, aside a, aside button').filter({ hasText: /Plugins|插件/i }),
    page.locator('a[href*="plugins"], [data-testid*="plugins"]'),
    page.getByText(PLUGINS_NAV_RE),
  ]
  for (const loc of candidates) {
    if (await tryClickFirst(loc, 3000)) {
      const ok = await page
        .getByText(TAB_LABEL_RE)
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (ok) return
    }
  }
  const base = new URL(page.url())
  await page.goto(`${base.origin}/plugins${base.search}`, {
    waitUntil: 'domcontentloaded',
    timeout: 30000,
  })
  await page.getByText(TAB_LABEL_RE).first().waitFor({ state: 'visible', timeout: 20000 })
}

async function openToolchainTab(page) {
  const tabCandidates = [
    page.getByRole('tab', { name: TAB_LABEL_RE }),
    page.getByRole('button', { name: TAB_LABEL_RE }),
    page.getByText(TAB_LABEL_RE),
  ]
  for (const loc of tabCandidates) {
    if (await tryClickFirst(loc, 4000)) {
      const ok = await page
        .locator('[data-testid="toolchain-tab"]')
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (ok) return
    }
  }
  throw new Error('Could not activate Plugin Tools / 体检与开发 tab')
}

async function describeUiDebug(page) {
  try {
    return await page.evaluate(() => {
      const doc = globalThis.document
      return {
        url: globalThis.location?.href,
        tabs: [...doc.querySelectorAll('[role="tab"]')].map((el) => ({
          id: el.id,
          selected: el.getAttribute('aria-selected'),
          text: el.textContent?.trim(),
        })),
        pkgCards: [...doc.querySelectorAll('li[data-plugin-package]')].map((el) =>
          el.getAttribute('data-plugin-package'),
        ),
        headings: [...doc.querySelectorAll('h1, h2, h3, h4')]
          .slice(0, 10)
          .map((el) => el.textContent?.trim()),
      }
    })
  } catch {
    return null
  }
}

async function openPluginDetailSection(page) {
  const installedCandidates = [
    page.locator('[data-plugin-header-part="tabs"] [role="tab"][id$="-installed"]'),
    page.locator('[data-plugin-header-part="tabs"] [role="tab"]').first(),
    page.getByRole('tab', { name: INSTALLED_TAB_RE }),
    page.getByRole('button', { name: INSTALLED_TAB_RE }),
  ]
  for (const loc of installedCandidates) {
    if (await tryClickFirst(loc, 4000)) {
      const listVisible = await page
        .locator('li[data-plugin-package]')
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .then(() => true)
        .catch(() => false)
      if (listVisible) break
    }
  }

  const itemCandidates = [
    page.locator('li[data-plugin-package="dsh-plugin-toolchain"] button').first(),
    page.locator('li[data-plugin-package] button').first(),
    page.getByRole('button', { name: /dsh-plugin-toolchain/i }),
    page.getByText(/dsh-plugin-toolchain/i),
  ]
  for (const loc of itemCandidates) {
    if (await tryClickFirst(loc, 5000)) {
      const shown = await page
        .locator('[data-testid="toolchain-detail-section"]')
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .then(() => true)
        .catch(() => false)
      if (shown) return
    }
  }
  const dbg = await describeUiDebug(page)
  throw new Error(
    `plugins.detail.section ([data-testid="toolchain-detail-section"]) did not render; page=${JSON.stringify(dbg)}`,
  )
}

export default async function toolchainUiE2eSpec({ page, h, expect }) {
  const httpErrors = []
  const requestErrors = []
  page.on('response', (res) => {
    if (res.status() >= 400 && !res.url().includes('favicon')) {
      httpErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`)
    }
  })
  page.on('requestfailed', (req) => {
    if (!req.url().includes('favicon')) {
      requestErrors.push(`${req.method()} ${req.url()} (${req.failure()?.errorText || 'failed'})`)
    }
  })

  // 1. 零 allowedWorkspaces 覆盖直测 host overview 路由，验证 0.4.0 Workspace Environments 自动发现。
  const overview = await page.evaluate(async () => {
    const res = await fetch('/api/dsh-plugin-toolchain/overview', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  })
  expect(overview.status === 200, `overview expected HTTP 200, got ${overview.status}`)
  expect(
    Array.isArray(overview.body?.workspaces) && overview.body.workspaces.length >= 1,
    `overview expected workspaces.length >= 1 without allowedWorkspaces override, got ${JSON.stringify(overview.body)}`,
  )

  // 2. 打开 Plugins 页并切换到「Plugin Tools / 体检与开发」标签页，验证工作区选择器与 Preview Plan 真实响应。
  await openPluginsPage(page)
  await openToolchainTab(page)
  await page.locator('[data-testid="toolchain-workspace-select"]').first().waitFor({
    state: 'visible',
    timeout: 10000,
  })
  await page.locator('[data-testid="toolchain-mode-create"]').first().click({ timeout: 10000 })
  const previewBtn = page.locator('[data-testid="toolchain-preview-create-btn"]').first()
  await previewBtn.waitFor({ state: 'visible', timeout: 10000 })
  const [planRes] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.url().includes('/api/dsh-plugin-toolchain/project-plan') &&
        res.request().method() === 'POST',
      { timeout: 15000 },
    ),
    previewBtn.click({ timeout: 10000 }),
  ])
  expect(planRes.status() === 200, `project-plan expected HTTP 200, got ${planRes.status()}`)
  const planBody = await planRes.json()
  expect(planBody?.ok === true, `project-plan expected ok=true, got ${JSON.stringify(planBody)}`)
  expect(
    Array.isArray(planBody?.conflicts) && planBody.conflicts.length === 0,
    `project-plan expected 0 conflicts, got ${JSON.stringify(planBody?.conflicts)}`,
  )
  const previewBox = page.locator('[data-testid="toolchain-create-preview"]').first()
  await previewBox.waitFor({ state: 'visible', timeout: 15000 })
  const previewText = await previewBox.innerText()
  expect(
    previewText.includes('npx dsh-plugin-toolchain create'),
    `Preview Plan output missing create command: ${previewText}`,
  )
  await h.shot('toolchain-tab')

  // 3. 打开插件详情并验证 plugins.detail.section 渲染。
  await openPluginDetailSection(page)
  await h.shot('toolchain-detail')

  expect(httpErrors.length === 0, `unexpected HTTP >= 400 responses: ${httpErrors.join('; ')}`)
  expect(
    requestErrors.length === 0,
    `unexpected failed network requests: ${requestErrors.join('; ')}`,
  )
  console.log(
    '[toolchain-ui-e2e]',
    JSON.stringify({
      workspacesCount: overview.body.workspaces.length,
      previewPlanOk: planBody.ok,
      previewConflicts: planBody.conflicts.length,
      detailSectionRendered: true,
      httpErrors: httpErrors.length,
      requestErrors: requestErrors.length,
    }),
  )
}

function runE2eSubprocess(e2eBin, cfgPath, channel) {
  const r = spawnSync(
    process.execPath,
    [e2eBin, 'run', '--config', cfgPath, '--channel', channel],
    { cwd: ROOT, stdio: 'inherit', timeout: 300_000 },
  )
  if (r.error) throw new Error(`dsh-plugin-e2e spawn error: ${r.error.message || r.error}`)
  if (r.signal) throw new Error(`dsh-plugin-e2e terminated by signal ${r.signal}`)
  if (r.status !== 0) throw new Error(`dsh-plugin-e2e exited with status ${r.status}`)
}

async function runCli() {
  const e2eBin = join(ROOT, 'packages', 'dsh-plugin-e2e', 'bin', 'dsh-plugin-e2e.mjs')
  const pluginDir = join(ROOT, 'packages', 'dsh-plugin-toolchain')
  const selfPath = fileURLToPath(import.meta.url)
  const channel =
    process.env.DSH_E2E_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chromium')
  const dir = await createTempHome('uie2e')
  let ok = false
  try {
    const cfgPath = join(dir, 'e2e.config.mjs')
    const cfgContent = [
      'export default {',
      `  plugin: ${JSON.stringify(pluginDir)},`,
      `  spec: ${JSON.stringify(selfPath)},`,
      `  out: ${JSON.stringify(join(dir, 'out'))},`,
      "  lane: 'browser',",
      `  channel: ${JSON.stringify(channel)},`,
      '  failOnPageError: true,',
      '}',
      '',
    ].join('\n')
    writeFileSync(cfgPath, cfgContent, 'utf8')
    runE2eSubprocess(e2eBin, cfgPath, channel)
    ok = true
  } catch (err) {
    console.error('toolchain UI e2e error:', err?.message || err)
  } finally {
    if (ok) {
      const cleanRes = await safeRemoveHome(dir, { reason: 'toolchain-ui-e2e' })
      if (cleanRes?.dryRun === true) {
        console.log('toolchain UI e2e cleanup dry-run (kept):', dir)
      } else if (!cleanRes?.removed && cleanRes?.reason !== 'missing') {
        console.error('toolchain UI e2e cleanup failed:', JSON.stringify(cleanRes))
        ok = false
      }
    } else {
      console.error('toolchain UI e2e artifacts kept:', dir)
    }
  }
  console.log(ok ? 'toolchain UI e2e ok' : 'toolchain UI e2e FAIL')
  process.exit(ok ? 0 : 1)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli()
}
