/** Deterministic CAD door quotation workflow: snapshot, classify, price, annotate, and commit. */
import { createHash, randomUUID } from 'node:crypto'
import type { CadDoorItem, CadQuoteSettings, CadQuoteSummary, CadViewBox } from '../domain.ts'
import { computeCadQuote } from '../domain.ts'
import type { CadPriceBook, CadDoorPriceQuote } from '../pricing.ts'
import { DEMO_PRICE_BOOK, priceCadDoor } from '../pricing.ts'
import {
  CAD_QUOTE_WORKFLOW, compileCadWorkflowInstruction,
  type CadWorkflowAnnotation, type CadWorkflowIssue, type CadWorkflowOptions,
  type CadWorkflowPriceLine, type CadWorkflowRun, type CadWorkflowStep, type CadWorkflowStepId,
} from '../workflow.ts'
import { annotateDxfText } from './annotate-dxf.ts'
import { buildCadCalloutOccupancy, layoutCadCallouts } from '../callout-layout.ts'
import { parseDxfDoors } from '../client/cad/parser.ts'
import { readDxfExtents, viewBoxFromExtents, viewBoxFromReport } from './dxf-extents.ts'
import type { CadQuotationStore } from './store.ts'

/** A stable, explicit workflow failure code for HTTP and Agent callers. */
export type CadWorkflowErrorCode = 'case-not-found' | 'invalid-workflow-options'

/** Typed workflow input failure. */
export class CadWorkflowError extends Error {
  /**
   * @param code - stable failure code.
   * @param message - developer-facing diagnostic.
   */
  constructor(readonly code: CadWorkflowErrorCode, message: string) {
    super(message)
    this.name = 'CadWorkflowError'
  }
}

/** Natural-language instruction plus optional explicitly typed overrides from an Agent tool. */
export interface CadWorkflowRequest {
  readonly instruction: string
  readonly options?: Partial<CadWorkflowOptions>
}

/**
 * Sorted-key JSON encoding used for all determinism digests.
 * @param value - JSON value to encode.
 * @returns canonical JSON text.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson only accepts finite numbers')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(item => item === undefined ? 'null' : canonicalJson(item)).join(',') + ']'
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort()
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}'
  }
  throw new TypeError('canonicalJson only accepts JSON values')
}

/**
 * Compute SHA-256 over canonical JSON.
 * @param value - JSON value to digest.
 * @returns lowercase hexadecimal digest.
 */
export function digestJson(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function sorted<T>(values: readonly T[], key: (value: T) => string): T[] {
  return [...values].sort((left, right) => {
    const a = key(left)
    const b = key(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function totalsFields(quote: CadQuoteSummary): Record<string, unknown> {
  return {
    currency: quote.currency, doorCount: quote.doorCount, areaM2: quote.areaM2, subtotal: quote.subtotal,
    discount: quote.discount, installation: quote.installation, taxable: quote.taxable, tax: quote.tax,
    total: quote.total, pendingCount: quote.pendingCount, confirmedCount: quote.confirmedCount,
    ignoredCount: quote.ignoredCount, unpricedCount: quote.unpricedCount,
  }
}

function businessDoor(door: CadDoorItem): Record<string, unknown> {
  return {
    type: door.type, widthMm: door.widthMm, heightMm: door.heightMm, quantity: door.quantity,
    status: door.status, unitPrice: door.unitPrice, source: door.source, confidence: door.confidence,
  }
}

function lineBusiness(line: CadWorkflowPriceLine): Record<string, unknown> {
  return {
    type: line.type, widthMm: line.widthMm, heightMm: line.heightMm, quantity: line.quantity,
    classification: line.classification, model: line.model, unitPrice: line.unitPrice, amount: line.amount,
    ruleId: line.ruleId,
  }
}

function checkedOptions(compiled: CadWorkflowOptions, overrides: Partial<CadWorkflowOptions> | undefined): CadWorkflowOptions {
  const options: CadWorkflowOptions = {
    autoConfirm: overrides?.autoConfirm ?? compiled.autoConfirm,
    annotate: overrides?.annotate ?? compiled.annotate,
    taxRatePct: overrides?.taxRatePct ?? compiled.taxRatePct,
    discountPct: overrides?.discountPct ?? compiled.discountPct,
    installationPerDoor: overrides?.installationPerDoor ?? compiled.installationPerDoor,
  }
  if (options.taxRatePct < 0 || options.taxRatePct > 100) throw new CadWorkflowError('invalid-workflow-options', 'taxRatePct must be between 0 and 100')
  if (options.discountPct < 0 || options.discountPct > 100) throw new CadWorkflowError('invalid-workflow-options', 'discountPct must be between 0 and 100')
  if (options.installationPerDoor < 0 || options.installationPerDoor > 1_000_000) throw new CadWorkflowError('invalid-workflow-options', 'installationPerDoor must be between 0 and 1000000')
  return options
}

function annotationName(fileName: string, runId: string): string {
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || 'drawing'
  return `${base}.quotation-${runId.slice(0, 8)}.dxf`
}

function viewBoxFromDxf(text: string): CadViewBox | null {
  const extents = readDxfExtents(text)
  return extents === null ? null : viewBoxFromExtents(extents)
}

function step(id: CadWorkflowStepId, inputDigest: string, outputDigest: string): CadWorkflowStep {
  return { id, version: 1, inputDigest, outputDigest }
}

/**
 * Execute the fixed CAD quotation workflow for one saved case and commit its result.
 * Models only choose typed options; this function owns the node order, classification, pricing, and annotation.
 * @param store - CAD quotation store that owns the input snapshot and receives the run.
 * @param caseId - saved case id.
 * @param request - instruction text and optional explicit typed overrides.
 * @param priceBook - explicit price book snapshot; defaults to the built-in demo book.
 * @returns the immutable run record.
 */
export function runCadQuoteWorkflow(
  store: CadQuotationStore, caseId: string, request: CadWorkflowRequest, priceBook: CadPriceBook = DEMO_PRICE_BOOK,
): CadWorkflowRun {
  const detail = store.getCase(caseId)
  if (detail === undefined) throw new CadWorkflowError('case-not-found', `case not found: ${caseId}`)
  const current = detail.case
  const compiled = compileCadWorkflowInstruction(request.instruction, current.quoteSettings)
  const options = checkedOptions(compiled.options, request.options)
  const priceBookDigest = digestJson(priceBook)
  const inputDigest = digestJson({
    workflowId: CAD_QUOTE_WORKFLOW.id,
    workflowVersion: CAD_QUOTE_WORKFLOW.version,
    rulesVersion: CAD_QUOTE_WORKFLOW.rulesVersion,
    priceBookDigest,
    options,
    quoteSettings: {
      taxRatePct: current.quoteSettings.taxRatePct,
      discountPct: current.quoteSettings.discountPct,
      installationPerDoor: current.quoteSettings.installationPerDoor,
    },
    doors: sorted(current.doors.map(businessDoor), canonicalJson),
  })
  const runId = randomUUID()
  const now = new Date().toISOString()
  const steps: CadWorkflowStep[] = [step('snapshot', inputDigest, inputDigest)]
  const issues: CadWorkflowIssue[] = []
  const nextDoors: CadDoorItem[] = [...current.doors]
  const lines: CadWorkflowPriceLine[] = []

  current.doors.forEach((door, index) => {
    if (door.status === 'ignored') return
    if (door.status === 'pending' && !options.autoConfirm) {
      issues.push({ code: 'pending-not-included', doorId: door.id, detail: door.type })
      return
    }
    if (door.widthMm === null || door.heightMm === null || door.widthMm <= 0 || door.heightMm <= 0) {
      issues.push({ code: 'missing-dimensions', doorId: door.id, detail: door.type })
      return
    }
    const priced: CadDoorPriceQuote | null = priceCadDoor(priceBook, door)
    if (priced === null) {
      issues.push({ code: 'price-unavailable', doorId: door.id, detail: door.type })
      return
    }
    lines.push({
      doorId: door.id, type: door.type, widthMm: door.widthMm, heightMm: door.heightMm, quantity: door.quantity,
      classification: priced.classification, model: priced.model, unitPrice: priced.unitPrice,
      amount: roundMoney(door.quantity * priced.unitPrice), ruleId: priced.ruleId,
    })
    nextDoors[index] = { ...door, status: 'confirmed', unitPrice: priced.unitPrice, updatedAt: now }
  })

  const sortedLines = sorted(lines, line => canonicalJson([
    line.type.trim().toUpperCase(), line.widthMm, line.heightMm, line.classification, line.model,
    line.unitPrice, line.quantity, line.amount, line.ruleId,
  ]))
  if (sortedLines.length === 0) issues.push({ code: 'no-priced-doors', doorId: null, detail: 'no eligible sized door lines were confirmed' })
  const quoteSettings: CadQuoteSettings = {
    ...current.quoteSettings, taxRatePct: options.taxRatePct, discountPct: options.discountPct,
    installationPerDoor: options.installationPerDoor,
  }
  const totals = computeCadQuote(nextDoors, quoteSettings)

  const classified = sortedLines.map(line => ({
    doorId: line.doorId, type: line.type, widthMm: line.widthMm, heightMm: line.heightMm,
    classification: line.classification, model: line.model, ruleId: line.ruleId,
  }))
  const classifyDigest = digestJson(classified.map(item => ({
    type: item.type, widthMm: item.widthMm, heightMm: item.heightMm,
    classification: item.classification, model: item.model, ruleId: item.ruleId,
  })))
  steps.push(step('classify', steps[0]?.outputDigest ?? inputDigest, classifyDigest))

  const priceDigest = digestJson({ lines: sortedLines.map(lineBusiness), totals: totalsFields(totals) })
  steps.push(step('price', classifyDigest, priceDigest))

  let annotation: CadWorkflowAnnotation = { available: false, fileName: null, sha256: null, textCount: 0 }
  let annotatedDxf: string | null = null
  if (options.annotate) {
    const dxfText = store.getDxfText(caseId)
    if (dxfText === null) {
      issues.push({ code: 'dxf-unavailable', doorId: null, detail: 'no DXF backing text was persisted for this drawing' })
    } else {
      const viewBox = current.drawing?.viewBox ?? viewBoxFromDxf(dxfText)
      const fallbackBox = viewBox ?? viewBoxFromReport(parseDxfDoors(dxfText))
      if (fallbackBox === null) {
        issues.push({ code: 'dxf-unavailable', doorId: null, detail: 'the drawing has no usable viewBox or extents' })
      } else {
        const doors = nextDoors.filter(door => door.status !== 'ignored').map(door => ({
          id: door.id, type: door.type, anchors: door.anchors,
        }))
        const preview = store.getPreview(caseId)
        const occupancy = preview === null ? null : buildCadCalloutOccupancy(preview, fallbackBox)
        const layout = layoutCadCallouts(doors, fallbackBox, occupancy)
        const quoteHeader = `CAD quotation | ${priceBook.id} v${priceBook.version} | workflow v${CAD_QUOTE_WORKFLOW.version}`
        const quoteTotalRow = `Total CNY ${totals.total.toFixed(2)} | subtotal ${totals.subtotal.toFixed(2)} | tax ${totals.tax.toFixed(2)} | discount ${totals.discount.toFixed(2)} | installation ${totals.installation.toFixed(2)}`
        const annotated = annotateDxfText(dxfText, {
          viewBox: fallbackBox, layout, summary: [quoteHeader, quoteTotalRow],
          unplaced: doors.filter(door => door.anchors.length === 0).length,
        })
        if (annotated === null) {
          issues.push({ code: 'dxf-unavailable', doorId: null, detail: 'the DXF has no complete ENTITIES section' })
        } else {
          annotatedDxf = annotated.text
          if (annotated.unplaced > 0) {
            issues.push({ code: 'annotation-unplaced', doorId: null, detail: `${annotated.unplaced} door lines had no usable anchor` })
          }
          annotation = {
            available: true, fileName: annotationName(current.drawing?.fileName ?? 'drawing.dxf', runId),
            sha256: createHash('sha256').update(annotated.text).digest('hex'), textCount: annotated.textCount,
          }
        }
      }
    }
  }
  const annotationDigest = digestJson({ available: annotation.available, textCount: annotation.textCount, sha256: annotation.sha256 })
  steps.push(step('annotate', priceDigest, annotationDigest))

  const status: CadWorkflowRun['status'] = issues.length === 0 ? 'succeeded' : 'needs-review'
  const issueDigestFacts = sorted(issues.map(issue => ({ code: issue.code, detail: issue.detail })), canonicalJson)
  const outputDigest = digestJson({
    workflowId: CAD_QUOTE_WORKFLOW.id,
    workflowVersion: CAD_QUOTE_WORKFLOW.version,
    rulesVersion: CAD_QUOTE_WORKFLOW.rulesVersion,
    priceBookDigest,
    options,
    status,
    lines: sortedLines.map(lineBusiness),
    totals: totalsFields(totals),
    issues: issueDigestFacts,
    annotation: { available: annotation.available, textCount: annotation.textCount, sha256: annotation.sha256 },
  })
  steps.push(step('commit', digestJson({ priceDigest, annotationDigest, totals: totalsFields(totals) }), outputDigest))

  const run: CadWorkflowRun = {
    id: runId, caseId, workflowId: CAD_QUOTE_WORKFLOW.id, workflowVersion: CAD_QUOTE_WORKFLOW.version,
    rulesVersion: CAD_QUOTE_WORKFLOW.rulesVersion, priceBookId: priceBook.id, priceBookDigest,
    priceBookVersion: priceBook.version,
    instruction: request.instruction, recognized: compiled.recognized, notes: compiled.notes,
    options, status, inputDigest, outputDigest, steps, lines: sortedLines, issues,
    totals, annotation, createdAt: now,
  }
  store.saveWorkflowRun(caseId, { doors: nextDoors, quoteSettings, run, annotatedDxf })
  return run
}
