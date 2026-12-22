// @vitest-environment node
/** Deterministic CAD quotation workflow, pricing, DXF annotation, and re-upload preservation. */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SAMPLE_DXF } from '../src/client/cad/demo.ts'
import { parseDxfDoors } from '../src/client/cad/parser.ts'
import { DEFAULT_QUOTE_SETTINGS, type CadCaseDetail } from '../src/domain.ts'
import { annotateDxfText } from '../src/host/annotate-dxf.ts'
import { layoutCadCallouts } from '../src/callout-layout.ts'
import { canonicalJson, digestJson, runCadQuoteWorkflow } from '../src/host/workflow-engine.ts'
import { CadQuotationStore } from '../src/host/store.ts'
import { DEMO_PRICE_BOOK, priceCadDoor } from '../src/pricing.ts'
import { compileCadWorkflowInstruction } from '../src/workflow.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function store(): CadQuotationStore {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cad-workflow-'))
  roots.push(root)
  return new CadQuotationStore(root)
}
const INSTRUCTION = '确认尺寸完整的门，按标准/非标价目表报价并标注图纸，税率13%，安装费每樘50元。'
const VIEWBOX = [0, -4000, 8000, 4000] as const
const WITH_EXTRA = SAMPLE_DXF.replace(
  '\n0\nENDSEC\n0\nEOF', '\n0\nINSERT\n8\n门\n2\nM1221\n10\n5000\n20\n500\n30\n0\n0\nENDSEC\n0\nEOF',
)

function importSample(s: CadQuotationStore, name: string, dxf = WITH_EXTRA): CadCaseDetail {
  const created = s.createCase({ name })
  const report = parseDxfDoors(dxf)
  s.saveDrawing(created.id, {
    fileName: `${name}.dxf`, fileSize: dxf.length, format: 'dxf', report, svg: null,
    sourceBytes: new TextEncoder().encode(dxf), dxfText: dxf, viewBox: VIEWBOX,
  })
  return s.getCase(created.id) as CadCaseDetail
}

it('prices exact standard sizes and falls back to the explicit non-standard formula without guessing missing sizes', () => {
  const m0921 = priceCadDoor(DEMO_PRICE_BOOK, { id: 'a', type: 'm0921', widthMm: 900, heightMm: 2100 })
  expect(m0921).toMatchObject({ classification: 'standard', model: 'M0921', unitPrice: 1280 })
  const m1221 = priceCadDoor(DEMO_PRICE_BOOK, { id: 'b', type: 'M1221', widthMm: 1200, heightMm: 2100 })
  expect(m1221).toMatchObject({ classification: 'nonstandard', model: 'NS-M1221-1200x2100', unitPrice: 1790 })
  expect(priceCadDoor(DEMO_PRICE_BOOK, { id: 'c', type: 'M1221', widthMm: 1200, heightMm: null })).toBeNull()
})

it('compiles bounded natural-language controls and rejects out-of-range adjustments', () => {
  const compiled = compileCadWorkflowInstruction(INSTRUCTION, DEFAULT_QUOTE_SETTINGS)
  expect(compiled.options).toEqual({ autoConfirm: true, annotate: true, taxRatePct: 13, discountPct: 0, installationPerDoor: 50 })
  expect(compiled.recognized).toEqual(expect.arrayContaining(['auto-confirm', 'annotate', 'tax', 'installation']))
  const refused = compileCadWorkflowInstruction('不确认，也不要标注', DEFAULT_QUOTE_SETTINGS)
  expect(refused.options).toMatchObject({ autoConfirm: false, annotate: false })
  const invalid = compileCadWorkflowInstruction('税率 150%', DEFAULT_QUOTE_SETTINGS)
  expect(invalid.options.taxRatePct).toBe(0)
  expect(invalid.notes).toContain('tax-out-of-range')
  const english = compileCadWorkflowInstruction('Confirm all, annotate, tax 9%, discount 5%, installation 20', DEFAULT_QUOTE_SETTINGS)
  expect(english.options).toEqual({ autoConfirm: true, annotate: true, taxRatePct: 9, discountPct: 5, installationPerDoor: 20 })
})

it('produces the same business digests for equivalent fresh inputs and for a repeat run', () => {
  const s = store()
  const first = importSample(s, 'First')
  const run1 = runCadQuoteWorkflow(s, first.case.id, { instruction: INSTRUCTION })
  expect(run1.status).toBe('succeeded')
  expect(run1.options).toMatchObject({ autoConfirm: true, taxRatePct: 13, installationPerDoor: 50 })
  expect(run1.lines).toHaveLength(5)
  expect(run1.lines.find(line => line.type === 'M1221')).toMatchObject({ classification: 'nonstandard', unitPrice: 1790 })
  expect(run1.totals).toMatchObject({ subtotal: 12750, installation: 400, taxable: 13150, tax: 1709.5, total: 14859.5 })
  expect(run1.steps.map(step => step.id)).toEqual(['snapshot', 'classify', 'price', 'annotate', 'commit'])
  expect(run1.steps.at(-1)?.outputDigest).toBe(run1.outputDigest)
  expect(run1.annotation.available).toBe(true)
  const annotated = s.getAnnotatedDxf(run1.id)?.toString('utf8') ?? ''
  expect(annotated).toContain('CAD-QUOTATION')
  expect(annotated).toContain('Total CNY 14859.50')
  expect(parseDxfDoors(annotated).totalDoors).toBe(8)
  expect(s.getDxfText(first.case.id)).toBe(WITH_EXTRA)
  expect(createHash('sha256').update(WITH_EXTRA).digest('hex')).toBe(s.getCase(first.case.id)?.case.drawing?.sourceDigest)
  const applied = s.getCase(first.case.id) as CadCaseDetail
  expect(applied.case.doors.every(door => door.status === 'confirmed')).toBe(true)
  expect(applied.case.doors.find(door => door.type === 'M1221')?.unitPrice).toBe(1790)

  const secondRun = runCadQuoteWorkflow(s, first.case.id, { instruction: INSTRUCTION })
  expect(secondRun.outputDigest).toBe(run1.outputDigest)

  const second = importSample(s, 'Second')
  const thirdRun = runCadQuoteWorkflow(s, second.case.id, { instruction: INSTRUCTION })
  expect(thirdRun.outputDigest).toBe(run1.outputDigest)
  expect(thirdRun.inputDigest).toBe(run1.inputDigest)
  expect(s.listWorkflowRuns(first.case.id)).toHaveLength(2)
})

it('leaves pending and undersized doors for review without guessing prices', () => {
  const s = store()
  const created = importSample(s, 'Review')
  s.addDoor(created.case.id, { type: 'M1221', widthMm: null, heightMm: 2100, quantity: 1 })
  const pending = runCadQuoteWorkflow(s, created.case.id, { instruction: '标注图纸，不确认' })
  expect(pending.status).toBe('needs-review')
  expect(pending.lines).toHaveLength(0)
  expect(pending.issues.some(issue => issue.code === 'pending-not-included')).toBe(true)
  const confirmed = runCadQuoteWorkflow(s, created.case.id, { instruction: INSTRUCTION })
  expect(confirmed.status).toBe('needs-review')
  expect(confirmed.issues.some(issue => issue.code === 'missing-dimensions')).toBe(true)
  expect(confirmed.lines.some(line => line.type === 'M1221' && line.widthMm === null)).toBe(false)
  expect(confirmed.lines).toHaveLength(5)
})

it('preserves reviewed rows and manual lines when the drawing is uploaded again, and keeps rows on extraction failure', () => {
  const s = store()
  const created = importSample(s, 'Reupload')
  const before = s.getCase(created.case.id) as CadCaseDetail
  const row = before.case.doors[0]
  if (row === undefined) throw new Error('sample produced no door row')
  s.updateDoor(created.case.id, row.id, { status: 'confirmed', unitPrice: 4321, note: 'reviewed' })
  s.addDoor(created.case.id, { type: 'Manual', widthMm: 800, heightMm: 2000, unitPrice: 99, status: 'confirmed' })
  const report = parseDxfDoors(WITH_EXTRA)
  s.saveDrawing(created.case.id, {
    fileName: 'again.dxf', fileSize: 1, format: 'dxf', report, svg: null,
    sourceBytes: new TextEncoder().encode(WITH_EXTRA), dxfText: WITH_EXTRA, viewBox: VIEWBOX,
  })
  const merged = s.getCase(created.case.id) as CadCaseDetail
  expect(merged.case.doors.find(door => door.id === row.id)).toMatchObject({ status: 'confirmed', unitPrice: 4321, note: 'reviewed' })
  expect(merged.case.doors.find(door => door.type === 'Manual')).toMatchObject({ unitPrice: 99, status: 'confirmed' })
  const count = merged.case.doors.length
  s.saveDrawing(created.case.id, { fileName: 'broken.dwg', fileSize: 1, format: 'dwg', report: null, svg: null })
  const failed = s.getCase(created.case.id) as CadCaseDetail
  expect(failed.case.doors).toHaveLength(count)
  expect(failed.case.drawing?.extractionUnavailable).toBe(true)
})

it('inserts annotation TEXT entities before ENDSEC and leaves the original door entity sequence readable', () => {
  const layout = layoutCadCallouts([
    { id: 'door-1', type: 'M0921', anchors: [[0.25, 0.2], [0.5, 0.4]] },
  ], VIEWBOX)
  const result = annotateDxfText(SAMPLE_DXF, {
    viewBox: VIEWBOX, layout, summary: ['Quotation total CNY 100.00'],
  })
  expect(result).not.toBeNull()
  expect(result?.text).toContain('8\nCAD-QUOTATION')
  expect(result?.unplaced).toBe(0)
  expect(result?.textCount).toBe(3)
  expect(result?.text).not.toContain('CNY1280.00')
  expect(result?.text).toContain('\n0\nLINE\n8\nCAD-QUOTATION')
  expect(parseDxfDoors(result?.text ?? '').totalDoors).toBe(parseDxfDoors(SAMPLE_DXF).totalDoors)
  expect(annotateDxfText('0\nSECTION\n2\nHEADER\n0\nENDSEC\n0\nEOF', { viewBox: VIEWBOX, layout, summary: [] })).toBeNull()
})

it('rejects invalid explicit workflow options and has stable canonical JSON', () => {
  const s = store()
  const created = importSample(s, 'Invalid')
  expect(() => runCadQuoteWorkflow(s, created.case.id, { instruction: '', options: { taxRatePct: 101 } })).toThrow('taxRatePct')
  expect(() => runCadQuoteWorkflow(s, 'missing', { instruction: '' })).toThrow('case not found')
  expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}')
  expect(digestJson({ b: 1, a: 2 })).toBe(digestJson({ a: 2, b: 1 }))
})
