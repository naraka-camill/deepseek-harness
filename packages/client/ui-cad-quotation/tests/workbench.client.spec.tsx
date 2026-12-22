// @vitest-environment jsdom
/** The CAD workbench lists quotation cases, uploads a drawing, confirms a door, and computes its quote. */
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '../src/client/index.ts'
import { parseCadBytes } from '../src/client/cad/parser.ts'
import { CAD_PANEL_ID, CAD_LOCALE_NAMESPACE } from '../src/client/constants.ts'
import type { CadWorkflowRun } from '../src/workflow.ts'
import {
  DEFAULT_QUOTE_SETTINGS, computeCadQuote, doorItemsFromReport, summarizeCadCase,
  type CadCase, type CadCaseDetail, type CadDoorItem, type CadQuoteSettings,
} from '../src/domain.ts'

let runtime: SlotTestRuntime | undefined

afterEach(async () => {
  if (runtime !== undefined) await runtime.dispose()
  runtime = undefined
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function bench() {
  const current = await SlotTestRuntime.create()
  runtime = current
  const locale = new LocaleRuntime(current.ctx)
  locale.setLocale('en')
  current.ctx.provide('locale', locale)
  current.slots.installLocale(locale)
  await current.declare({
    main: { kind: 'keyed', scope: 'root' },
    'sidebar.panellist': { kind: 'list', scope: 'root' },
  })
  await current.mount({ inject, apply })
  return { runtime: current, locale }
}

interface FakeResponse {
  ok: boolean
  status: number
  json(): Promise<unknown>
}
interface FakeBody extends Partial<CadDoorItem> {
  name?: string
  customer?: string
  quoteSettings?: Partial<CadQuoteSettings>
  instruction?: string
}
interface FakeServer {
  cases: CadCase[]
  previews: Map<string, string>
  runs: CadWorkflowRun[]
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<FakeResponse>
}

function makeDoor(id: string, type: string, status: CadDoorItem['status'] = 'pending'): CadDoorItem {
  return {
    id, type, widthMm: 900, heightMm: 2100, quantity: 1, unitPrice: null, status, source: 'block',
    confidence: 'medium', anchors: [], note: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function createFakeServer(): FakeServer {
  const state = { cases: [] as CadCase[], previews: new Map<string, string>(), runs: [] as CadWorkflowRun[] }
  let sequence = 0
  const newId = (prefix: string): string => `${prefix}-${++sequence}`
  const detail = (item: CadCase): CadCaseDetail => ({
    case: item, quote: computeCadQuote(item.doors, item.quoteSettings), preview: state.previews.get(item.id) ?? null,
  })
  const reply = (payload: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => payload })
  const updateCase = (id: string, change: (item: CadCase) => CadCase): CadCase => {
    const index = state.cases.findIndex(item => item.id === id)
    const changed = change(state.cases[index] as CadCase)
    state.cases[index] = changed
    return changed
  }
  const handleFetch: FakeServer['fetch'] = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost')
    const path = url.pathname.replace(/^\/api\/cad-quotation/, '')
    const method = init?.method ?? 'GET'
    const bodyText = typeof init?.body === 'string' ? init.body : null
    const body: FakeBody = bodyText === null ? {} : JSON.parse(bodyText) as FakeBody
    if (path === '/cases' && method === 'GET') return reply({ ok: true, cases: state.cases.map(summarizeCadCase) })
    if (path === '/cases' && method === 'POST') {
      const now = new Date().toISOString()
      const item: CadCase = {
        id: newId('case'), name: body.name ?? 'Untitled', customer: body.customer ?? '', createdAt: now, updatedAt: now,
        drawing: null, doors: [], quoteSettings: DEFAULT_QUOTE_SETTINGS,
      }
      state.cases.push(item)
      return reply({ ok: true, detail: detail(item) })
    }
    const caseMatch = /^\/cases\/([^/]+)$/.exec(path)
    const uploadMatch = /^\/cases\/([^/]+)\/drawing$/.exec(path)
    const doorMatch = /^\/cases\/([^/]+)\/doors\/([^/]+)$/.exec(path)
    const workflowMatch = /^\/cases\/([^/]+)\/workflow$/.exec(path)
    const workflowsMatch = /^\/cases\/([^/]+)\/workflows$/.exec(path)
    const id = caseMatch?.[1] ?? uploadMatch?.[1] ?? doorMatch?.[1] ?? workflowMatch?.[1] ?? workflowsMatch?.[1] ?? ''
    const item = state.cases.find(entry => entry.id === id)
    if (caseMatch !== null && item !== undefined) {
      if (method === 'GET') return reply({ ok: true, detail: detail(item) })
      if (method === 'PATCH') {
        const next = updateCase(id, entry => ({
          ...entry,
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.customer === 'string' ? { customer: body.customer } : {}),
          ...(body.quoteSettings !== undefined ? { quoteSettings: { ...entry.quoteSettings, ...body.quoteSettings } } : {}),
        }))
        return reply({ ok: true, detail: detail(next) })
      }
    }
    if (uploadMatch !== null && method === 'POST' && item !== undefined) {
      const bytes = init?.body instanceof ArrayBuffer ? new Uint8Array(init.body) : new Uint8Array()
      const report = parseCadBytes(bytes)
      const next = updateCase(id, entry => ({
        ...entry,
        drawing: {
          fileName: url.searchParams.get('fileName') ?? 'drawing.dxf', fileSize: bytes.byteLength, format: 'dxf', importedAt: new Date().toISOString(),
          dxfVersion: report.dxfVersion, unit: report.unit, totalDoors: report.totalDoors, insertCount: report.insertCount,
          unknownSizeTypes: report.unknownSizeTypes, typeCount: report.rows.length, hasPreview: false, viewBox: null,
        },
        doors: doorItemsFromReport(report, new Date().toISOString(), () => newId('door')),
      }))
      return reply({ ok: true, detail: detail(next) })
    }
    if (doorMatch !== null && method === 'PATCH' && item !== undefined) {
      const doorPatch: Partial<CadDoorItem> = body
      const next = updateCase(id, entry => ({
        ...entry,
        doors: entry.doors.map(door => door.id === doorMatch[2]
          ? { ...door, ...doorPatch, id: door.id, createdAt: door.createdAt, updatedAt: new Date().toISOString() }
          : door),
      }))
      return reply({ ok: true, detail: detail(next) })
    }
    if (workflowsMatch !== null && method === 'GET' && item !== undefined) {
      return reply({ ok: true, runs: state.runs.filter(run => run.caseId === id) })
    }
    if (workflowMatch !== null && method === 'POST' && item !== undefined) {
      const next = updateCase(id, entry => ({
        ...entry, updatedAt: new Date().toISOString(),
        quoteSettings: { ...entry.quoteSettings, taxRatePct: 13, installationPerDoor: 50 },
        doors: entry.doors.map(door => ({ ...door, status: 'confirmed' as const, unitPrice: 1280 })),
      }))
      const quote = computeCadQuote(next.doors, next.quoteSettings)
      const run: CadWorkflowRun = {
        id: 'run-1', caseId: id, workflowId: 'cad.quote', workflowVersion: 1, rulesVersion: 1,
        priceBookId: 'demo-2026.1', priceBookVersion: '1', priceBookDigest: 'p'.repeat(64),
        instruction: body.instruction ?? '', recognized: ['auto-confirm', 'annotate'], notes: [],
        options: { autoConfirm: true, annotate: true, taxRatePct: 13, discountPct: 0, installationPerDoor: 50 },
        status: 'succeeded', inputDigest: 'a'.repeat(64), outputDigest: 'b'.repeat(64),
        steps: [{ id: 'snapshot', version: 1, inputDigest: 'a'.repeat(64), outputDigest: 'a'.repeat(64) }],
        lines: quote.lines.map(line => ({
          doorId: line.doorId, type: line.type, widthMm: line.widthMm ?? 900, heightMm: line.heightMm ?? 2100,
          quantity: line.quantity, classification: 'standard', model: line.type, unitPrice: line.unitPrice, amount: line.amount, ruleId: 'fake-rule',
        })),
        issues: [], totals: quote,
        annotation: { available: true, fileName: 'annotated.dxf', sha256: 'c'.repeat(64), textCount: 4 },
        createdAt: new Date().toISOString(),
      }
      state.runs.unshift(run)
      return reply({ ok: true, run, detail: detail(next) })
    }
    return reply({ ok: false, code: 'not-found' }, 404)
  }
  return { ...state, fetch: handleFetch }
}

it('adds the left-sidebar CAD entry and its keyed main page', async () => {
  const server = createFakeServer()
  vi.stubGlobal('fetch', server.fetch)
  const { runtime, locale } = await bench()
  const sidebar = runtime.slots.entries('sidebar.panellist')
  expect(sidebar).toHaveLength(1)
  expect(sidebar[0]?.options.id).toBe(CAD_PANEL_ID)
  const icon = runtime.renderSlot('sidebar.panellist', { size: 16, active: false }, { only: CAD_PANEL_ID })
  expect(icon.container.querySelector('svg')).not.toBeNull()
  locale.setLocale('zh')
  await waitFor(() => { expect(locale.bind(CAD_LOCALE_NAMESPACE)('panel.label')).toBe('CAD门制报价') })
  expect(runtime.slots.entries('main').some(entry => entry.options.key === CAD_PANEL_ID)).toBe(true)
})

it('creates a quote case from an empty workspace', async () => {
  const server = createFakeServer()
  vi.stubGlobal('fetch', server.fetch)
  const { runtime } = await bench()
  const { view } = runtime.renderSlot('main', {}, { entryKey: CAD_PANEL_ID })
  expect(view.getByRole('heading', { name: 'CAD door quotation' })).toBeTruthy()
  await waitFor(() => { expect(view.getAllByRole('button', { name: 'New quote' }).length).toBeGreaterThan(0) })
  fireEvent.click(view.getAllByRole('button', { name: 'New quote' })[0]!)
  await waitFor(() => { expect(server.cases).toHaveLength(1) })
  expect(view.getByLabelText('Quote name')).toBeTruthy()
  expect(view.getByRole('button', { name: 'Upload drawing' })).toBeTruthy()
  expect(view.getByRole('heading', { name: 'Door schedule and review' })).toBeTruthy()
})

it('loads the sample drawing, confirms a priced door, and updates the quote total', async () => {
  const now = new Date().toISOString()
  const server = createFakeServer()
  server.cases.push({
    id: 'case-1', name: 'Door quote', customer: '', createdAt: now, updatedAt: now, drawing: null, doors: [],
    quoteSettings: DEFAULT_QUOTE_SETTINGS,
  })
  vi.stubGlobal('fetch', server.fetch)
  const { runtime } = await bench()
  const { view } = runtime.renderSlot('main', {}, { entryKey: CAD_PANEL_ID })
  await waitFor(() => { expect(view.getByRole('button', { name: 'Load sample drawing' })).toBeTruthy() })
  fireEvent.click(view.getByRole('button', { name: 'Load sample drawing' }))
  await waitFor(() => { expect(view.getByText('7 doors · 4 types')).toBeTruthy() })
  expect(view.getAllByText('sample-drawing.dxf').length).toBeGreaterThan(0)
  const typeButton = view.getByRole('button', { name: /M0921/ })
  fireEvent.click(typeButton)
  const priceInput = view.getByLabelText('Unit price (CNY)')
  fireEvent.change(priceInput, { target: { value: '500' } })
  fireEvent.click(view.getByRole('button', { name: 'Confirm and price' }))
  await waitFor(() => { expect(view.getAllByText('¥1500.00').length).toBeGreaterThanOrEqual(1) })
  expect(server.cases[0]?.doors.some(door => door.status === 'confirmed')).toBe(true)
})

it('shows a pending door line seeded from the report and lets the reviewer change its status', async () => {
  const now = new Date().toISOString()
  const door = makeDoor('door-1', 'M0921')
  const server = createFakeServer()
  server.cases.push({
    id: 'case-1', name: 'Door quote', customer: '', createdAt: now, updatedAt: now,
    drawing: { fileName: 'sample.dxf', fileSize: 10, format: 'dxf', importedAt: now, dxfVersion: 'AC1027', unit: 'mm', totalDoors: 1, insertCount: 1, unknownSizeTypes: 0, typeCount: 1, hasPreview: false, viewBox: null },
    doors: [door], quoteSettings: DEFAULT_QUOTE_SETTINGS,
  })
  vi.stubGlobal('fetch', server.fetch)
  const { runtime } = await bench()
  const { view } = runtime.renderSlot('main', {}, { entryKey: CAD_PANEL_ID })
  await waitFor(() => { expect(view.getByRole('button', { name: /M0921/ })).toBeTruthy() })
  expect(view.getByText('1 pending · 0 confirmed · 0 ignored')).toBeTruthy()
  const row = view.getByRole('button', { name: /M0921/ })
  expect(within(row).getByText('Pending')).toBeTruthy()
  fireEvent.click(row)
  fireEvent.click(view.getByRole('button', { name: 'Ignore' }))
  await waitFor(() => { expect(view.getByText('0 pending · 0 confirmed · 1 ignored')).toBeTruthy() })
})

it('runs the deterministic workflow from a natural-language instruction and exposes the annotated download', async () => {
  const now = new Date().toISOString()
  const server = createFakeServer()
  server.cases.push({
    id: 'case-1', name: 'Workflow quote', customer: '', createdAt: now, updatedAt: now,
    drawing: { fileName: 'sample.dxf', fileSize: 10, format: 'dxf', importedAt: now, dxfVersion: 'AC1027', unit: 'mm', totalDoors: 1, insertCount: 1, unknownSizeTypes: 0, typeCount: 1, hasPreview: false, viewBox: null },
    doors: [makeDoor('door-1', 'M0921')], quoteSettings: DEFAULT_QUOTE_SETTINGS,
  })
  vi.stubGlobal('fetch', server.fetch)
  const { runtime } = await bench()
  const { view } = runtime.renderSlot('main', {}, { entryKey: CAD_PANEL_ID })
  await waitFor(() => { expect(view.getByRole('heading', { name: 'Deterministic quotation workflow' })).toBeTruthy() })
  const instruction = view.getByLabelText('Instruction for this run') as HTMLTextAreaElement
  expect(instruction.value).toContain('Confirm complete doors')
  fireEvent.change(instruction, { target: { value: '确认并标注，税率13%，安装费50元' } })
  fireEvent.click(view.getByRole('button', { name: 'Run deterministic workflow' }))
  await waitFor(() => { expect(view.getByText('Workflow total: ¥1502.90')).toBeTruthy() })
  expect(server.runs).toHaveLength(1)
  expect(view.getByText('Succeeded')).toBeTruthy()
  expect(view.getAllByText('Standard').length).toBeGreaterThan(0)
  const download = view.getByRole('link', { name: 'Download annotated DXF' }) as HTMLAnchorElement
  expect(download.getAttribute('download')).toBe('annotated.dxf')
  expect(download.href).toContain('/api/cad-quotation/workflows/run-1/annotation')
  expect(view.getByText('Output digest bbbbbbbbbbbb')).toBeTruthy()
})

it('keeps continuous zoom on the transform layer and rasterizes after 400 ms idle', async () => {
  const now = new Date().toISOString()
  const server = createFakeServer()
  const door = { ...makeDoor('door-1', 'M0921'), anchors: [[0.5, 0.5] as [number, number]] }
  server.cases.push({
    id: 'case-1', name: 'Zoom quote', customer: '', createdAt: now, updatedAt: now,
    drawing: { fileName: 'zoom.dwg', fileSize: 10, format: 'dwg', importedAt: now, dxfVersion: 'AC1027', unit: 'mm', totalDoors: 1, insertCount: 1, unknownSizeTypes: 0, typeCount: 1, hasPreview: true, viewBox: [0, 0, 100, 100] },
    doors: [door], quoteSettings: DEFAULT_QUOTE_SETTINGS,
  })
  server.previews.set('case-1', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" />')
  vi.stubGlobal('fetch', server.fetch)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cad-preview')
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  const { runtime } = await bench()
  const { view } = runtime.renderSlot('main', {}, { entryKey: CAD_PANEL_ID })
  await waitFor(() => { expect(view.getByRole('img', { name: 'DWG drawing preview: zoom.dwg' })).toBeTruthy() })
  const stage = view.getByRole('img', { name: 'DWG drawing preview: zoom.dwg' }).parentElement
  if (stage === null) throw new Error('drawing stage is missing')
  await waitFor(() => { expect(stage.style.width).toBe('800px') })

  vi.useFakeTimers()
  fireEvent.click(view.getByRole('button', { name: 'Zoom in' }))
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  expect(stage.style.transform).toContain('scale(1.25)')
  expect(stage.style.width).toBe('800px')

  fireEvent.click(view.getByRole('button', { name: 'Zoom in' }))
  await act(async () => { await vi.advanceTimersByTimeAsync(399) })
  expect(stage.style.transform).toContain('scale(1.5)')
  expect(stage.style.width).toBe('800px')

  await act(async () => { await vi.advanceTimersToNextTimerAsync() })
  expect(stage.style.transform).toContain('scale(1)')
  expect(stage.style.width).toBe('1200px')
})
