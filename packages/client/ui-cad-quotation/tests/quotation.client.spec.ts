// @vitest-environment node
/** Domain quote math and JSON persistence for the CAD quotation framework. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { computeCadQuote, doorItemsFromReport, type CadDoorItem, type CadQuoteSettings } from '../src/domain.ts'
import type { CadDoorReport } from '../src/client/cad/types.ts'
import { CadQuotationStore } from '../src/host/store.ts'
import { parseDxfDoors } from '../src/client/cad/parser.ts'
import { SAMPLE_DXF } from '../src/client/cad/demo.ts'

const settings: CadQuoteSettings = { currency: 'CNY', taxRatePct: 13, discountPct: 10, installationPerDoor: 50, remark: '' }
const stamp = '2026-01-01T00:00:00.000Z'
function door(overrides: Partial<CadDoorItem> = {}): CadDoorItem {
  return {
    id: 'door-1', type: 'M0921', widthMm: 900, heightMm: 2100, quantity: 2, unitPrice: 1000,
    status: 'confirmed', source: 'block', confidence: 'medium', anchors: [], note: '', createdAt: stamp, updatedAt: stamp,
    ...overrides,
  }
}

afterEach(() => { /* tests own their temp directory and remove it in each body */ })

it('computes confirmed door subtotal, discount, installation, tax, and review counts', () => {
  const quote = computeCadQuote([
    door(),
    door({ id: 'door-2', status: 'pending', widthMm: null, unitPrice: null }),
    door({ id: 'door-3', status: 'ignored' }),
  ], settings)
  expect(quote.lines).toHaveLength(1)
  expect(quote.subtotal).toBe(2000)
  expect(quote.discount).toBe(200)
  expect(quote.installation).toBe(100)
  expect(quote.taxable).toBe(1900)
  expect(quote.tax).toBe(247)
  expect(quote.total).toBe(2147)
  expect(quote.pendingCount).toBe(1)
  expect(quote.ignoredCount).toBe(1)
  expect(quote.doorCount).toBe(2)
  expect(quote.areaM2).toBe(3.78)
})

it('normalizes door block insertion points into anchors on the matching aggregated rows', () => {
  const report = parseDxfDoors(SAMPLE_DXF)
  let next = 0
  const items = doorItemsFromReport(report, stamp, () => `door-${++next}`, [0, -4000, 8000, 4000])
  expect(report.instances).toHaveLength(7)
  expect(items.map(item => item.anchors.length)).toEqual([3, 2, 1, 1])
  const firstAnchor = items[0]?.anchors[0]
  expect(firstAnchor?.[0]).toBeCloseTo(1200 / 8000)
  expect(firstAnchor?.[1]).toBeCloseTo(0.8)
  expect(doorItemsFromReport(report, stamp, () => 'no-box', null)[0]?.anchors).toEqual([])
})

it('marks label-derived rows as annotation extraction and keeps their points as anchors', () => {
  const report: CadDoorReport = {
    dxfVersion: 'AC1027', unit: 'mm',
    rows: [{ type: 'FM1034', widthMm: 1000, heightMm: 3400, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' }],
    instances: [{ type: 'FM1034', widthMm: 1000, heightMm: 3400, layer: 'WINDOW_TEXT', x: 2000, y: 3000 }],
    totalDoors: 1, insertCount: 0, unknownSizeTypes: 0,
  }
  const items = doorItemsFromReport(report, stamp, () => 'door-label', [0, -4000, 8000, 4000])
  expect(items[0]).toMatchObject({
    type: 'FM1034', widthMm: 1000, heightMm: 3400, quantity: 1, source: 'annotation', confidence: 'medium', note: 'WINDOW_TEXT',
  })
  expect(items[0]?.anchors[0]?.[0]).toBeCloseTo(0.25)
  expect(items[0]?.anchors[0]?.[1]).toBeCloseTo(0.25)
})

it('preserves reviewed annotation-derived rows when a drawing is uploaded again', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cad-quotation-labels-'))
  try {
    const store = new CadQuotationStore(root)
    const created = store.createCase({ name: 'Label quote' })
    const report: CadDoorReport = {
      dxfVersion: 'AC1027', unit: 'mm',
      rows: [{ type: 'FM1034', widthMm: 1000, heightMm: 3400, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' }],
      instances: [{ type: 'FM1034', widthMm: 1000, heightMm: 3400, layer: 'WINDOW_TEXT', x: 2000, y: 3000 }],
      totalDoors: 1, insertCount: 0, unknownSizeTypes: 0,
    }
    store.saveDrawing(created.id, { fileName: 'labels.dxf', fileSize: 123, format: 'dxf', report, svg: null })
    const first = store.getCase(created.id)?.case.doors[0]
    expect(first).toMatchObject({ type: 'FM1034', widthMm: 1000, heightMm: 3400, source: 'annotation' })
    if (first === undefined) return
    store.updateDoor(created.id, first.id, { status: 'confirmed', unitPrice: 1234 })
    store.saveDrawing(created.id, { fileName: 'labels.dxf', fileSize: 123, format: 'dxf', report, svg: null })
    expect(store.getCase(created.id)?.case.doors[0]).toMatchObject({
      id: first.id, status: 'confirmed', unitPrice: 1234, source: 'annotation',
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('persists cases, seeded door lines, edits, review states, and quote settings across store instances', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cad-quotation-'))
  try {
    const store = new CadQuotationStore(root)
    const created = store.createCase({ name: 'Sample quote', customer: 'ACME' })
    expect(store.listCases()).toHaveLength(1)
    const report = parseDxfDoors(SAMPLE_DXF)
    store.saveDrawing(created.id, { fileName: 'sample.dxf', fileSize: 123, format: 'dxf', report, svg: null })
    let detail = store.getCase(created.id)
    expect(detail?.quote.pendingCount).toBe(report.rows.length)
    expect(detail?.case.doors.reduce((total, item) => total + item.quantity, 0)).toBe(report.totalDoors)
    const first = detail?.case.doors[0]
    expect(first).toBeDefined()
    if (first === undefined) return
    store.updateDoor(created.id, first.id, { status: 'confirmed', widthMm: 900, heightMm: 2100, unitPrice: 1234.5, quantity: 1 })
    store.patchCase(created.id, { quoteSettings: { taxRatePct: 13, discountPct: 0, installationPerDoor: 10 } })
    detail = store.getCase(created.id)
    expect(detail?.quote.confirmedCount).toBe(1)
    expect(detail?.quote.taxable).toBe(round2(1234.5 + 10))
    expect(detail?.quote.tax).toBe(161.79)
    expect(detail?.quote.total).toBe(1406.29)
    const reopened = new CadQuotationStore(root).getCase(created.id)
    expect(reopened?.case.doors.find(item => item.id === first.id)?.status).toBe('confirmed')
    expect(reopened?.case.quoteSettings.taxRatePct).toBe(13)
    const added = new CadQuotationStore(root).addDoor(created.id, { type: 'Manual' })
    expect(added.case.doors).toHaveLength(report.rows.length + 1)
    expect(added.case.doors.at(-1)?.anchors).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

function round2(value: number): number { return Math.round(value * 100) / 100 }
