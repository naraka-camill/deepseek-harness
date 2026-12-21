/** CAD quotation domain records shared by the Host service and the browser workbench. */
import type { CadDoorReport, CadDrawingUnit } from './client/cad/types.ts'

/** Workflow state of one door line. Only confirmed lines enter a quote. */
export type CadDoorStatus = 'pending' | 'confirmed' | 'ignored'

/** Where a door line came from. */
export type CadDoorSource = 'block' | 'annotation' | 'manual'

/** How strongly the extracted values are supported. */
export type CadDoorConfidence = 'high' | 'medium' | 'low' | 'manual'

/** Normalized drawing-space point relative to the visible SVG viewBox: x, y in 0..1. */
export type CadDoorPoint = readonly [number, number]

/** SVG viewBox tuple: x, y, width, height. */
export type CadViewBox = readonly [number, number, number, number]

/** One reviewable door line in a quotation case. */
export interface CadDoorItem {
  readonly id: string
  readonly type: string
  readonly widthMm: number | null
  readonly heightMm: number | null
  readonly quantity: number
  readonly unitPrice: number | null
  readonly status: CadDoorStatus
  readonly source: CadDoorSource
  readonly confidence: CadDoorConfidence
  /** Normalized points of the door blocks or visible labels represented by this line. */
  readonly anchors: readonly CadDoorPoint[]
  readonly note: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** Fields accepted when the author adds a manual door line. */
export interface CadDoorDraft {
  readonly type?: string
  readonly widthMm?: number | null
  readonly heightMm?: number | null
  readonly quantity?: number
  readonly unitPrice?: number | null
  readonly status?: CadDoorStatus
  readonly source?: CadDoorSource
  readonly confidence?: CadDoorConfidence
  readonly note?: string
}

/** Mutable financial settings of one case. */
export interface CadQuoteSettings {
  readonly currency: 'CNY'
  readonly taxRatePct: number
  readonly discountPct: number
  readonly installationPerDoor: number
  readonly remark: string
}

/** Default settings used for a newly created case. */
export const DEFAULT_QUOTE_SETTINGS: CadQuoteSettings = {
  currency: 'CNY', taxRatePct: 0, discountPct: 0, installationPerDoor: 0, remark: '',
}

/** Drawing metadata retained with the case; preview SVG and source bytes stay on disk. */
export interface CadDrawingRecord {
  readonly fileName: string
  readonly fileSize: number
  readonly format: 'dxf' | 'dwg'
  readonly importedAt: string
  readonly dxfVersion: string | null
  readonly unit: CadDrawingUnit
  readonly totalDoors: number
  readonly insertCount: number
  readonly unknownSizeTypes: number
  readonly typeCount: number
  readonly hasPreview: boolean
  readonly viewBox: CadViewBox | null
  /** SHA-256 of the original uploaded drawing bytes when source persistence was available. */
  readonly sourceDigest?: string
  /** Whether a decoded/exported ASCII DXF backing text was saved for deterministic annotation. */
  readonly dxfAvailable?: boolean
  /** Content-addressed preview file key; omitted for older records that used previews/<case id>.svg. */
  readonly previewDigest?: string | null
  /** True when the latest upload could not be parsed for doors; prior door rows are retained for review. */
  readonly extractionUnavailable?: boolean
}

/** Durable quotation case. */
export interface CadCase {
  readonly id: string
  readonly name: string
  readonly customer: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly drawing: CadDrawingRecord | null
  readonly doors: readonly CadDoorItem[]
  readonly quoteSettings: CadQuoteSettings
}

/** Compact case card in the case list. */
export interface CadCaseSummary {
  readonly id: string
  readonly name: string
  readonly customer: string
  readonly updatedAt: string
  readonly fileName: string | null
  readonly doorCount: number
  readonly confirmedCount: number
  readonly total: number
  readonly currency: 'CNY'
}

/** One priced line in the computed quote. */
export interface CadQuoteLine {
  readonly doorId: string
  readonly type: string
  readonly widthMm: number | null
  readonly heightMm: number | null
  readonly quantity: number
  readonly unitPrice: number
  readonly amount: number
  readonly areaM2: number
}

/** Server-computed quote totals and review counts. */
export interface CadQuoteSummary {
  readonly currency: 'CNY'
  readonly lines: readonly CadQuoteLine[]
  readonly doorCount: number
  readonly areaM2: number
  readonly subtotal: number
  readonly discount: number
  readonly installation: number
  readonly taxable: number
  readonly tax: number
  readonly total: number
  readonly pendingCount: number
  readonly confirmedCount: number
  readonly ignoredCount: number
  readonly unpricedCount: number
}

/** Case detail returned by the Host for the active workbench. */
export interface CadCaseDetail {
  readonly case: CadCase
  readonly quote: CadQuoteSummary
  /** Stored preview SVG for a DWG revision, when one exists. */
  readonly preview: string | null
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/**
 * Compute the quote from confirmed doors. Pending and ignored doors stay visible in the review counts.
 * Unit price is per door set; installation is per set; discount applies to the door subtotal before tax.
 * @param doors - all door lines in the case.
 * @param settings - versioned settings of the case.
 * @returns line amounts and totals in CNY.
 */
export function computeCadQuote(doors: readonly CadDoorItem[], settings: CadQuoteSettings): CadQuoteSummary {
  const lines: CadQuoteLine[] = []
  let areaM2 = 0
  let subtotal = 0
  let installation = 0
  let unpricedCount = 0
  for (const door of doors) {
    if (door.status !== 'confirmed') continue
    const unitPrice = door.unitPrice ?? 0
    if (door.unitPrice === null) unpricedCount++
    const amount = round(door.quantity * unitPrice, 2)
    const lineArea = door.widthMm !== null && door.heightMm !== null
      ? round((door.widthMm * door.heightMm / 1_000_000) * door.quantity, 3)
      : 0
    areaM2 += lineArea
    subtotal += amount
    installation += door.quantity * settings.installationPerDoor
    lines.push({
      doorId: door.id, type: door.type, widthMm: door.widthMm, heightMm: door.heightMm,
      quantity: door.quantity, unitPrice, amount, areaM2: lineArea,
    })
  }
  const normalizedSubtotal = round(subtotal, 2)
  const discount = round(normalizedSubtotal * settings.discountPct / 100, 2)
  const normalizedInstallation = round(installation, 2)
  const taxable = round(Math.max(0, normalizedSubtotal - discount) + normalizedInstallation, 2)
  const tax = round(taxable * settings.taxRatePct / 100, 2)
  return {
    currency: 'CNY', lines, doorCount: lines.reduce((sum, line) => sum + line.quantity, 0),
    areaM2: round(areaM2, 3), subtotal: normalizedSubtotal, discount, installation: normalizedInstallation,
    taxable, tax, total: round(taxable + tax, 2),
    pendingCount: doors.filter(door => door.status === 'pending').length,
    confirmedCount: doors.filter(door => door.status === 'confirmed').length,
    ignoredCount: doors.filter(door => door.status === 'ignored').length,
    unpricedCount,
  }
}

/**
 * Build one summary row from a case without transferring its preview or door rows to the case list.
 * @param item - stored case.
 * @returns compact case card fields.
 */
export function summarizeCadCase(item: CadCase): CadCaseSummary {
  const quote = computeCadQuote(item.doors, item.quoteSettings)
  return {
    id: item.id, name: item.name, customer: item.customer, updatedAt: item.updatedAt,
    fileName: item.drawing?.fileName ?? null, doorCount: item.doors.length,
    confirmedCount: quote.confirmedCount, total: quote.total, currency: quote.currency,
  }
}

/** Convert a DXF drawing unit into millimetres for manual box dimensions.
 * @param unit - DXF header drawing unit.
 * @returns millimetres represented by one drawing unit.
 */
export function millimetresPerUnit(unit: CadDrawingUnit): number {
  switch (unit) {
    case 'cm': return 10
    case 'm': return 1000
    case 'in': return 25.4
    case 'ft': return 304.8
    case 'mm': case 'unitless': return 1
    case 'unknown': return 1
  }
}

function cadDoorKey(type: string, widthMm: number | null, heightMm: number | null): string {
  return `${type}\u0000${widthMm ?? ''}\u0000${heightMm ?? ''}`
}

/** Convert a door report into pending review lines for a new drawing revision.
 * @param report - aggregates extracted from DXF door blocks or visible labels.
 * @param now - ISO timestamp assigned to the new lines.
 * @param newId - id factory for distinct door records.
 * @param viewBox - visible SVG viewBox used to normalize insertion points, when a preview exists.
 * @returns one pending door line per aggregated report row, each carrying any matching insertion markers.
 */
export function doorItemsFromReport(
  report: CadDoorReport, now: string, newId: () => string, viewBox: CadViewBox | null = null,
): CadDoorItem[] {
  const anchorsByRow = new Map<string, CadDoorPoint[]>()
  if (viewBox !== null) {
    for (const instance of report.instances) {
      if (instance.x === null || instance.y === null) continue
      const x = (instance.x - viewBox[0]) / viewBox[2]
      const y = (-instance.y - viewBox[1]) / viewBox[3]
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) continue
      const key = cadDoorKey(instance.type, instance.widthMm, instance.heightMm)
      const anchors = anchorsByRow.get(key) ?? []
      anchors.push([x, y])
      anchorsByRow.set(key, anchors)
    }
  }
  return report.rows.map(row => ({
    id: newId(), type: row.type, widthMm: row.widthMm, heightMm: row.heightMm, quantity: row.count,
    unitPrice: null, status: 'pending', source: row.sizeSource === 'label' ? 'annotation' : 'block',
    confidence: row.sizeSource === 'none' ? 'low' : 'medium',
    anchors: anchorsByRow.get(cadDoorKey(row.type, row.widthMm, row.heightMm)) ?? [],
    note: row.layers.length > 0 ? row.layers.join(', ') : '', createdAt: now, updatedAt: now,
  }))
}
