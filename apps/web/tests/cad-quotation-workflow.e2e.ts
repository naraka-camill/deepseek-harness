/** Assembled-browser coverage for the CAD workbench deterministic quotation workflow. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser } from 'playwright'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold } from './scaffold.ts'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const OUT = '.artifacts/cad-workbench'

async function launchBrowser(): Promise<Browser> {
  const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  if (configured !== undefined && configured !== '') return chromium.launch({ executablePath: configured })
  if (process.platform === 'win32' && existsSync(EDGE)) return chromium.launch({ executablePath: EDGE })
  return chromium.launch()
}

it('uploads a DXF, runs the deterministic natural-language workflow, downloads the annotated DXF, and restores the run after reload', async () => {
  const scaffold = await launchWebScaffold({})
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
    const presets = await scaffold.ctx.agentPresets.list()
    const cadPreset = presets.find(preset => preset.id === 'cad-quotation')
    expect(cadPreset?.name).toBe('CAD 解析与预览')
    expect(cadPreset?.broken).toBeUndefined()
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    const nav = page.getByRole('button', { name: /CAD门制报价/ }).first()
    await nav.waitFor({ timeout: 30_000 })
    await nav.click()
    await page.getByRole('heading', { name: 'CAD 门制报价', level: 1 }).waitFor({ timeout: 15_000 })
    await page.getByRole('button', { name: '新建报价' }).first().click()
    await page.getByRole('button', { name: '载入示例图纸' }).waitFor({ timeout: 15_000 })
    await page.getByRole('button', { name: '载入示例图纸' }).click()
    await page.getByText('共 7 樘门 · 4 种规格').waitFor({ timeout: 30_000 })

    const instruction = page.getByLabel('本次运行的自然语言指令')
    await instruction.waitFor({ timeout: 15_000 })
    await instruction.fill('确认并标注，税率13%，安装费50元，折扣10%')
    await page.getByRole('button', { name: '运行确定性工作流' }).click()
    await page.getByText('工作流合计：¥11541.82').waitFor({ timeout: 30_000 })
    await page.getByText('已成功', { exact: true }).first().waitFor()
    expect(await page.locator('[data-workflow-panel] ol li').count()).toBe(5)
    expect(await page.getByText(/输出摘要 [0-9a-f]{12}/).count()).toBeGreaterThan(0)
    expect(await page.getByText('标准', { exact: true }).count()).toBeGreaterThan(0)
    expect(await page.getByLabel('单价（元）').inputValue()).toBe('1280')

    mkdirSync(OUT, { recursive: true })
    await page.locator('[data-workflow-panel]').scrollIntoViewIfNeeded()
    await page.getByText('工作流合计：¥11541.82').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(OUT, 'e2e-workflow-complete.png'), fullPage: true })

    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('link', { name: '下载已标注 DXF' }).click()
    const download = await downloadPromise
    const downloadPath = await download.path()
    if (downloadPath === null) throw new Error('download did not produce a local file')
    const annotated = readFileSync(downloadPath, 'utf8')
    expect(annotated).toContain('CAD-QUOTATION')
    expect(annotated).toContain('CNY1280.00')
    expect(annotated).toContain('Total CNY 11541.82')
    expect(download.suggestedFilename()).toMatch(/quotation-[0-9a-f]{8}\.dxf$/)

    await page.reload({ waitUntil: 'load' })
    await page.getByRole('button', { name: /CAD门制报价/ }).first().click()
    await page.getByText('工作流合计：¥11541.82').waitFor({ timeout: 30_000 })
    await page.getByRole('link', { name: '下载已标注 DXF' }).waitFor()
    expect(await page.getByText(/输入摘要 [0-9a-f]{12}/).count()).toBeGreaterThan(0)
  } finally {
    try { await browser.close() } finally { await scaffold.close() }
  }
})
