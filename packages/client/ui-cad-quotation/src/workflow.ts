/** Versioned CAD quotation workflow records and the constrained natural-language instruction compiler. */
import type { CadQuoteSettings, CadQuoteSummary } from './domain.ts'

/** Workflow identity and scheduler-owned versions. Change a version whenever its frozen behavior changes. */
export const CAD_QUOTE_WORKFLOW = { id: 'cad.quote', version: 1, rulesVersion: 1 } as const

/** Editable options compiled from an instruction or supplied explicitly by an Agent. */
export interface CadWorkflowOptions {
  readonly autoConfirm: boolean
  readonly annotate: boolean
  readonly taxRatePct: number
  readonly discountPct: number
  readonly installationPerDoor: number
}

/** Fixed nodes in the deterministic quotation pipeline. */
export type CadWorkflowStepId = 'snapshot' | 'classify' | 'price' | 'annotate' | 'commit'

/** Digest and identity of one completed node. */
export interface CadWorkflowStep {
  readonly id: CadWorkflowStepId
  readonly version: number
  readonly inputDigest: string
  readonly outputDigest: string
}

/** One priced door row produced by the workflow. */
export interface CadWorkflowPriceLine {
  readonly doorId: string
  readonly type: string
  readonly widthMm: number
  readonly heightMm: number
  readonly quantity: number
  readonly classification: 'standard' | 'nonstandard'
  readonly model: string
  readonly unitPrice: number
  readonly amount: number
  readonly ruleId: string
}

/** Stable reasons the workflow needs human review or could not annotate one candidate. */
export type CadWorkflowIssueCode =
  | 'missing-dimensions'
  | 'pending-not-included'
  | 'no-priced-doors'
  | 'price-unavailable'
  | 'dxf-unavailable'
  | 'annotation-unplaced'

/** Human-review fact; the UI localizes the code and keeps the diagnostic detail visible. */
export interface CadWorkflowIssue {
  readonly code: CadWorkflowIssueCode
  readonly doorId: string | null
  readonly detail: string
}

/** Summary of the annotated DXF artifact produced for a run. */
export interface CadWorkflowAnnotation {
  readonly available: boolean
  readonly fileName: string | null
  readonly sha256: string | null
  readonly textCount: number
}

/** Result produced by a run. Business digests exclude run ids and timestamps. */
export interface CadWorkflowRun {
  readonly id: string
  readonly caseId: string
  readonly workflowId: typeof CAD_QUOTE_WORKFLOW.id
  readonly workflowVersion: typeof CAD_QUOTE_WORKFLOW.version
  readonly rulesVersion: typeof CAD_QUOTE_WORKFLOW.rulesVersion
  readonly priceBookId: string
  readonly priceBookVersion: string
  readonly priceBookDigest: string
  readonly instruction: string
  readonly recognized: readonly string[]
  readonly notes: readonly string[]
  readonly options: CadWorkflowOptions
  readonly status: 'succeeded' | 'needs-review'
  readonly inputDigest: string
  readonly outputDigest: string
  readonly steps: readonly CadWorkflowStep[]
  readonly lines: readonly CadWorkflowPriceLine[]
  readonly issues: readonly CadWorkflowIssue[]
  readonly totals: CadQuoteSummary
  readonly annotation: CadWorkflowAnnotation
  readonly createdAt: string
}

/** Parsed, bounded instruction options plus evidence about what was recognized. */
export interface CadInstructionCompilation {
  readonly options: CadWorkflowOptions
  readonly recognized: readonly string[]
  readonly notes: readonly string[]
}

function positivePercentMatch(text: string, pattern: RegExp): number | null {
  const match = pattern.exec(text)
  const raw = match?.[1]
  if (raw === undefined) return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

/**
 * Compile only the supported natural-language controls into bounded quotation options.
 * The compiler never chooses data or business steps: the workflow always performs the same fixed sequence.
 * Unrecognized prose is retained in the instruction record but cannot change calculation rules.
 * @param text - user's natural-language instruction.
 * @param current - current quote settings used as defaults for fields not mentioned.
 * @returns typed options and stable recognition notes.
 */
export function compileCadWorkflowInstruction(text: string, current: CadQuoteSettings): CadInstructionCompilation {
  const recognized: string[] = []
  const notes: string[] = []
  let autoConfirm = false
  let annotate = true
  let taxRatePct = current.taxRatePct
  let discountPct = current.discountPct
  let installationPerDoor = current.installationPerDoor
  const refusesConfirm = /(?:不|无需|不要|不用)(?:自动)?确认|\b(?:do not|don't|no)\s+(?:auto[- ]?)?confirm\b/i.test(text)
  if (refusesConfirm) recognized.push('no-auto-confirm')
  else if (/(?:自动)?确认|\bconfirm\b/i.test(text)) { autoConfirm = true; recognized.push('auto-confirm') }
  const noAnnotate = /(?:不|无需|不要|不用)(?:要)?标注|跳过标注|\b(?:no|skip)\s+annotat/i.test(text)
  if (noAnnotate) { annotate = false; recognized.push('no-annotate') }
  else if (/标注|回写|\bannotat/i.test(text)) { annotate = true; recognized.push('annotate') }
  const tax = positivePercentMatch(text, /(?:税率|税点|tax(?:\s+rate)?)\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*%?/i)
  if (tax !== null) {
    if (tax >= 0 && tax <= 100) { taxRatePct = tax; recognized.push('tax') }
    else notes.push('tax-out-of-range')
  }
  const discount = positivePercentMatch(text, /(?:折扣|优惠|discount)\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*%?/i)
  if (discount !== null) {
    if (discount >= 0 && discount <= 100) { discountPct = discount; recognized.push('discount') }
    else notes.push('discount-out-of-range')
  }
  const installationPattern = new RegExp(
    '(?:安装费|安装单价|安装|installation(?:\\s+(?:fee|charge))?)\\s*'
    + '(?:每樘|每扇|per\\s+door)?\\s*[:：=]?\\s*(\\d+(?:\\.\\d+)?)\\s*(?:元|块|CNY|RMB)?', 'i',
  )
  const installation = positivePercentMatch(text, installationPattern)
  if (installation !== null) {
    if (installation >= 0 && installation <= 1_000_000) { installationPerDoor = installation; recognized.push('installation') }
    else notes.push('installation-out-of-range')
  }
  return { options: { autoConfirm, annotate, taxRatePct, discountPct, installationPerDoor }, recognized, notes }
}
