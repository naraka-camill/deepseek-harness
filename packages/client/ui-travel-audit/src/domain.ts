/** Shared travel expense audit data, deterministic input resolution, and standard-row rules. */
import type { TravelAttendanceSummaryView } from './shared.ts'

/** Frozen workflow identity used by immutable audit runs. */
export const TRAVEL_AUDIT_WORKFLOW = { id: 'travel.audit', version: 1, rulesVersion: 3 } as const

/** Rule constants owned by the deterministic audit engine. */
export const TRAVEL_AUDIT_RULES = {
  defaultOilRatePerKm: 0.5,
  oilAmountTolerance: 1,
  detailAmountTolerance: 0.01,
  invoiceAmountTolerance: 0.01,
  /** One-yuan rounding tolerance for printed yuan amounts and approval declarations. */
  claimSumTolerance: 1,
  approvalTotalTolerance: 1,
} as const

/** File classification used by extraction and the workbench list. */
export type TravelFileKind = 'claim' | 'invoice' | 'toll-summary' | 'payment' | 'approval' | 'other' | 'unclassified'

/** Categories represented by electronic invoices. */
export type TravelInvoiceCategory = 'accommodation' | 'toll' | 'transport' | 'parking' | 'other'

/** Where a parsed invoice fact came from. */
export type TravelInvoiceSource = 'pdf-text' | 'filename' | 'manual' | 'image-ocr'

/** Machine warnings produced by worksheet, workbook, and PDF extraction. */
export type TravelExtractWarning =
  | 'claim-sheet-missing'
  | 'claim-total-missing'
  | 'claim-items-missing'
  | 'claim-amounts-partial'
  | 'claim-km-missing'
  | 'standard-header-missing'
  | 'standard-no-rows'
  | 'pdf-text-empty'
  | 'pdf-unreadable'
  | 'filename-amount-used'

/** One file owned by a travel audit case. Bytes live content-addressed in the host store. */
export interface TravelFileRecord {
  readonly id: string
  readonly name: string
  readonly relativePath: string
  readonly size: number
  readonly sha256: string
  readonly addedAt: string
  readonly kind: TravelFileKind
  /** Text recognized from a screenshot image, kept to explain its classification without rerunning OCR. */
  readonly ocrText?: string
  /** Recognized grand total for a toll-summary document; absent for ordinary files. */
  readonly summaryTotal?: number | null
  /** Non-fatal extraction issues retained for the file list. */
  readonly warnings?: readonly TravelExtractWarning[]
  /** Absolute path of the latest classified copy in the selected audit workspace. */
  readonly workspacePath?: string | null
}

/** Non-negative customer-claim amount categories read from the reimbursement workbook. */
export interface TravelClaimAmounts {
  oilSubsidy: number | null
  carAllowance: number | null
  accommodation: number | null
  toll: number | null
  meal: number | null
  transportSubsidy: number | null
  transportTickets: number | null
  parking: number | null
  other: number | null
}

/** Cells that support parsed claim amounts. */
export interface TravelClaimEvidence {
  readonly total?: string
  readonly oilSubsidy?: string
  readonly carAllowance?: string
  readonly accommodation?: string
  readonly toll?: string
  readonly meal?: string
  readonly transportSubsidy?: string
  readonly transportTickets?: string
  readonly parking?: string
  readonly other?: string
  readonly tollLineTotal?: string
  readonly km?: string
}

/** Automatically parsed reimbursement-form facts. Manual overrides live separately on the case. */
export interface TravelClaimParse {
  readonly fileName: string
  readonly sheetName: string
  readonly applicant: string
  readonly department: string
  readonly purpose: string
  readonly periodStart: string
  readonly periodEnd: string
  readonly amounts: TravelClaimAmounts
  readonly total: number | null
  readonly km: number | null
  readonly tollLineTotal: number | null
  readonly evidence: TravelClaimEvidence
  readonly warnings: readonly TravelExtractWarning[]
}

/** Facts a reviewer can correct without editing the original attachment. */
export interface TravelManualFacts {
  applicant?: string
  department?: string
  travelStart?: string
  travelEnd?: string
  claimedTotal?: number | null
  nights?: number | null
  claimKm?: number | null
  approvalKm?: number | null
  approvalTotal?: number | null
  /** Legacy stored override; attendance is shown only and no longer used by audit rules. */
  missingAttendanceDays?: number | null
  amounts?: Partial<TravelClaimAmounts>
}

/** Authoritative audit inputs after applying manual overrides over parsed facts. */
export interface TravelResolvedFacts {
  readonly applicant: string
  readonly department: string
  readonly travelStart: string
  readonly travelEnd: string
  readonly claimedTotal: number | null
  readonly nights: number | null
  readonly claimKm: number | null
  readonly approvalKm: number | null
  readonly approvalTotal: number | null
  readonly amounts: TravelClaimAmounts
}

/** One parsed invoice page or a manually entered invoice associated with a source file. */
export interface TravelInvoiceRecord {
  readonly id: string
  readonly fileId: string
  readonly fileName: string
  readonly page: number | null
  readonly invoiceNo: string | null
  readonly invoiceDate: string | null
  readonly total: number | null
  readonly category: TravelInvoiceCategory
  readonly source: TravelInvoiceSource
  readonly note: string
}

/** One saved reimbursement audit case. */
export interface TravelAuditCase {
  readonly id: string
  readonly name: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly files: readonly TravelFileRecord[]
  readonly invoices: readonly TravelInvoiceRecord[]
  readonly claim: TravelClaimParse | null
  readonly manual: TravelManualFacts
  /** Latest XiaoBu attendance summary; displayed for reference only and not used by audit rules. */
  readonly attendance?: TravelAttendanceSummaryView | null
  /** DingTalk approval creation time (ISO), used for the workspace folder date rather than the travel date. */
  readonly approvalCreatedAt?: string | null
}

/** Compact case row returned by the list endpoint. */
export interface TravelCaseSummary {
  readonly id: string
  readonly name: string
  readonly applicant: string
  readonly updatedAt: string
  readonly fileCount: number
  readonly invoiceCount: number
  readonly claimedTotal: number | null
  readonly conclusion: TravelConclusion | null
  readonly lastAuditedAt: string | null
}

/** Case detail enriched with effective audit inputs before a run. */
export interface TravelCaseDetail {
  readonly case: TravelAuditCase
  readonly facts: TravelResolvedFacts
  readonly standardRow: TravelStandardRow | null
}

/** One parsed row of the reimbursement standard workbook. */
export interface TravelStandardRow {
  readonly sourceRow: number
  readonly company: string
  readonly department: string
  readonly name: string
  readonly accommodation: number | null
  readonly accommodationRaw: string
  readonly transport: number | null
  readonly transportRaw: string
  readonly meal: number | null
  readonly mealRaw: string
  readonly resident: string
  readonly notes: string
}

/** Immutable parsed snapshot of the uploaded standards workbook. */
export interface TravelStandardSnapshot {
  readonly fileName: string
  readonly sha256: string
  readonly importedAt: string
  readonly digest: string
  readonly rows: readonly TravelStandardRow[]
  readonly generalRules: readonly string[]
  readonly warnings: readonly TravelExtractWarning[]
}

/** Standard-row values that the deterministic rules can evaluate. */
export interface TravelStandardFlags {
  readonly oilRatePerKm: number | null
  readonly carAllowanceMonthly: number | null
  readonly ladderCarAllowance: boolean
  readonly monthlyCap: number | null
  readonly hasAccommodationSurcharge: boolean
}

function money(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.round(value * 100) / 100
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function parseNumberText(raw: string): number | null {
  const normalized = raw.replace(/[,\s，]/g, '')
  if (normalized === '') return null
  const match = /-?\d+(?:\.\d+)?/.exec(normalized)
  if (match === null) return null
  const value = Number(match[0])
  return Number.isFinite(value) ? value : null
}

/**
 * Resolve one employee's standard row by exact trimmed name, then by one unambiguous substring match.
 * @param snapshot - uploaded standard workbook snapshot, or null when none was imported.
 * @param name - applicant name from parsed facts or reviewer input.
 * @returns the matched row, or null when the row is absent or ambiguous.
 */
export function findStandardRow(snapshot: TravelStandardSnapshot | null, name: string): TravelStandardRow | null {
  if (snapshot === null) return null
  const needle = name.trim()
  if (needle === '') return null
  const exact = snapshot.rows.filter(row => row.name.trim() === needle)
  if (exact.length === 1) return exact[0] ?? null
  if (exact.length > 1) return null
  const partial = snapshot.rows.filter(row => row.name.trim().includes(needle) || needle.includes(row.name.trim()))
  return partial.length === 1 ? partial[0] ?? null : null
}

/**
 * Derive the fixed and conditional allowances explicitly written in one employee's notes.
 * Complex policies (city surcharge and ladder car allowance) are flagged for manual review rather than guessed.
 * @param row - employee standard row, or null.
 * @returns deterministic standard flags.
 */
export function standardFlags(row: TravelStandardRow | null): TravelStandardFlags {
  if (row === null) {
    return { oilRatePerKm: null, carAllowanceMonthly: null, ladderCarAllowance: false, monthlyCap: null, hasAccommodationSurcharge: false }
  }
  const notes = row.notes.replace(/\s+/g, ' ')
  const oilRate = /油补\s*[:：]?\s*([0-9]+(?:\.[0-9]+)?)\s*元\s*[/／]\s*公里/.exec(notes)
  const car = /车补\s*[:：]?\s*([0-9,]+(?:\.[0-9]+)?)\s*元\s*(?:[/／]\s*月|每月)?/.exec(notes)
  const monthly = /月报销(?:总额)?\s*(?:不超过|不超)\s*([0-9,]+(?:\.[0-9]+)?)\s*元/.exec(notes)
  const ladder = /(?:阶梯车补|车补[^。；;]{0,30}(?:低于|每增加|档))/u.test(notes)
  const surcharge = /(?:北上广深|省会城市)[^。；;]{0,24}(?:住宿|补贴|[+＋])|双人出行/u.test(notes)
  return {
    oilRatePerKm: oilRate === null ? TRAVEL_AUDIT_RULES.defaultOilRatePerKm : parseNumberText(oilRate[1] ?? ''),
    carAllowanceMonthly: ladder ? null : car === null ? null : parseNumberText(car[1] ?? ''),
    ladderCarAllowance: ladder,
    monthlyCap: monthly === null ? null : parseNumberText(monthly[1] ?? ''),
    hasAccommodationSurcharge: surcharge,
  }
}

/** Count inclusive calendar days between two YYYY-MM-DD dates; returns null for missing or reverse ranges. */
export function inclusiveDayCount(start: string, end: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return null
  const startMs = Date.parse(start + 'T00:00:00Z')
  const endMs = Date.parse(end + 'T00:00:00Z')
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null
  return Math.round((endMs - startMs) / 86_400_000) + 1
}

function emptyAmounts(): TravelClaimAmounts {
  return {
    oilSubsidy: null, carAllowance: null, accommodation: null, toll: null, meal: null,
    transportSubsidy: null, transportTickets: null, parking: null, other: null,
  }
}

/**
 * Combine automatically parsed facts and reviewer overrides into one authoritative snapshot.
 * Undefined manual fields inherit the parsed value; an explicit null clears that amount.
 * @param claim - parsed reimbursement workbook facts.
 * @param manual - reviewer-provided overrides.
 * @returns the inputs consumed by the deterministic audit engine.
 */
export function resolveTravelFacts(claim: TravelClaimParse | null, manual: TravelManualFacts): TravelResolvedFacts {
  const amounts = emptyAmounts()
  if (claim !== null) {
    for (const key of Object.keys(amounts) as Array<keyof TravelClaimAmounts>) amounts[key] = claim.amounts[key]
  }
  if (manual.amounts !== undefined) {
    for (const key of Object.keys(amounts) as Array<keyof TravelClaimAmounts>) {
      if (Object.prototype.hasOwnProperty.call(manual.amounts, key) && manual.amounts[key] !== undefined) {
        amounts[key] = manual.amounts[key] ?? null
      }
    }
  }
  const travelStart = manual.travelStart ?? claim?.periodStart ?? ''
  const travelEnd = manual.travelEnd ?? claim?.periodEnd ?? ''
  const days = inclusiveDayCount(travelStart, travelEnd)
  const nights = manual.nights !== undefined ? manual.nights : days === null ? null : Math.max(0, days - 1)
  return {
    applicant: (manual.applicant ?? claim?.applicant ?? '').trim(),
    department: (manual.department ?? claim?.department ?? '').trim(),
    travelStart, travelEnd,
    claimedTotal: manual.claimedTotal !== undefined ? money(manual.claimedTotal) : claim?.total ?? null,
    nights: nights === null ? null : Math.max(0, Math.trunc(nights)),
    claimKm: manual.claimKm !== undefined ? money(manual.claimKm) : claim?.km ?? null,
    approvalKm: manual.approvalKm !== undefined ? money(manual.approvalKm) : null,
    approvalTotal: manual.approvalTotal !== undefined ? money(manual.approvalTotal) : null,
    amounts,
  }
}

/** Status of one deterministic finding: a supported match, a definite error, or a point requiring a human. */
export type TravelFindingStatus = 'pass' | 'fail' | 'manual'

/** Audit conclusion. Manual cautions remain visible for passed runs; needs-review is reserved for missing core audit data. */
export type TravelConclusion = 'passed' | 'failed' | 'needs-review'

/** Stable finding identifiers whose copy is owned by the locale dictionaries. */
export type TravelFindingCode =
  | 'claim-total-missing'
  | 'claim-items-missing'
  | 'claim-sum-ok'
  | 'claim-sum-mismatch'
  | 'claim-period-mismatch'
  | 'travel-period-missing'
  | 'applicant-missing'
  | 'standard-missing'
  | 'standard-matched'
  | 'approval-total-ok'
  | 'approval-total-mismatch'
  | 'oil-claim-ok'
  | 'oil-car-bundled-ok'
  | 'oil-claim-mismatch'
  | 'oil-claim-missing'
  | 'oil-km-no-approval'
  | 'oil-km-mismatch'
  | 'oil-km-ok'
  | 'car-allowance-unsupported'
  | 'car-allowance-mismatch'
  | 'car-allowance-ok'
  | 'car-allowance-ladder-unverified'
  | 'meal-claim-mismatch'
  | 'meal-claim-ok'
  | 'transport-subsidy-mismatch'
  | 'transport-subsidy-ok'
  | 'toll-over-claim'
  | 'toll-within-invoices'
  | 'toll-no-invoices'
  | 'toll-detail-mismatch'
  | 'transport-tickets-over-claim'
  | 'transport-tickets-within'
  | 'transport-tickets-unverified'
  | 'accommodation-over-cap'
  | 'accommodation-within-cap'
  | 'accommodation-cap-unverified'
  | 'monthly-cap-exceeded'
  | 'monthly-cap-ok'
  | 'duplicate-invoice'
  | 'invoice-unreadable'
  | 'invoice-summary'
  | 'unclassified-files'
  | 'payment-unverified'
  | 'other-claim-unverified'
  | 'parking-claim-unverified'

/** One localized finding with numeric parameters and raw evidence references. */
export interface TravelFinding {
  readonly id: string
  readonly code: TravelFindingCode
  readonly status: TravelFindingStatus
  readonly material: boolean
  readonly params: Readonly<Record<string, string | number>>
  readonly evidence: readonly string[]
  readonly impact: number | null
}

/** One fixed pipeline step with deterministic digests. */
export interface TravelAuditStep {
  readonly id: 'snapshot' | 'standard' | 'evaluate' | 'summarize' | 'commit'
  readonly version: number
  readonly inputDigest: string
  readonly outputDigest: string
}

/** Aggregated invoice facts used in a run and shown in the workbench. */
export interface TravelInvoiceSummary {
  readonly invoiceCount: number
  readonly uniqueCount: number
  readonly unreadableCount: number
  readonly total: number
  readonly accommodation: number
  readonly toll: number
  readonly transport: number
  readonly parking: number
  readonly other: number
}

/** Immutable result of one audit run. Business digests exclude run ids and timestamps. */
export interface TravelAuditRun {
  readonly id: string
  readonly caseId: string
  readonly workflowId: typeof TRAVEL_AUDIT_WORKFLOW.id
  readonly workflowVersion: typeof TRAVEL_AUDIT_WORKFLOW.version
  readonly rulesVersion: typeof TRAVEL_AUDIT_WORKFLOW.rulesVersion
  readonly createdAt: string
  readonly conclusion: TravelConclusion
  readonly inputDigest: string
  readonly outputDigest: string
  readonly facts: TravelResolvedFacts
  readonly standardRow: TravelStandardRow | null
  readonly standardDigest: string | null
  readonly invoiceSummary: TravelInvoiceSummary
  readonly findings: readonly TravelFinding[]
  readonly steps: readonly TravelAuditStep[]
  readonly claimedTotal: number | null
  readonly estimatedAdjustment: number | null
  readonly estimatedPayable: number | null
}

/**
 * Short display helper shared by workbench rows and tests.
 * @param value - numeric amount or null.
 * @returns fixed two-decimal text without a currency symbol.
 */
export function amountText(value: number | null): string {
  return value === null ? '—' : value.toFixed(2)
}

/**
 * Keep parsed string fields purely text and trimmed for API inputs.
 * @param value - untrusted or stored text.
 * @returns trimmed text.
 */
export function trimmed(value: unknown): string {
  return text(value).trim()
}
