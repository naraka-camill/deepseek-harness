/** Wire constants shared by the travel audit browser client and Host routes. */
import type { TravelCaseDetail, TravelConclusion, TravelFileRecord, TravelFinding, TravelInvoiceSummary } from './domain.ts'

/** Root-relative prefix of the travel audit API. */
export const TRAVEL_AUDIT_API_PREFIX = '/api/travel-audit'

/** Largest single attachment accepted over HTTP or local import. */
export const TRAVEL_AUDIT_MAX_FILE_BYTES = 30 * 1024 * 1024

/** Largest number of source files accepted in one local directory import. */
export const TRAVEL_AUDIT_MAX_IMPORT_FILES = 500

/** Largest total source bytes accepted in one local directory import. */
export const TRAVEL_AUDIT_MAX_IMPORT_TOTAL_BYTES = 400 * 1024 * 1024

/** File extensions the deterministic extractor can consume or preserve as evidence. */
export const TRAVEL_AUDIT_FILE_EXTENSIONS = ['.xlsx', '.pdf', '.jpg', '.jpeg', '.png', '.webp'] as const

/** One DingTalk approval offered for import into a travel audit case. */
export interface TravelDingTalkApprovalView {
  readonly connectorId: string
  readonly connectorLabel: string
  readonly instanceId: string
  readonly title: string
  readonly applicant: string
  readonly department: string
  readonly purpose: string
  readonly periodStart: string
  readonly periodEnd: string
  readonly claimedTotal: number | null
  readonly status: string
  readonly createdAt: string
  /** applink.dingtalk.com deep link to the approval detail, or null when no corporate id is configured. */
  readonly link: string | null
  readonly attachmentCount: number
  /** Case already linked to this approval, when its import succeeded earlier. */
  readonly importedCaseId: string | null
}

/** Non-secret editable settings of one configured DingTalk connector. */
export interface TravelDingTalkConnectorSettingsView {
  readonly id: string
  readonly label: string
  readonly clientId: string
  readonly processCode: string
  readonly corpId: string
  readonly hasClientSecret: boolean
}

/** Non-secret connector availability and editable settings shown by the workbench. */
export interface TravelConnectorStatusView {
  readonly dingtalk: readonly TravelDingTalkConnectorSettingsView[]
  readonly xiaobu: { readonly label: string } | null
}

/** Input for adding or updating one DingTalk connector; an empty secret keeps the saved one. */
export interface TravelDingTalkConnectorInput {
  readonly id: string | null
  readonly label: string
  readonly clientId: string
  readonly clientSecret: string
  readonly processCode: string
  readonly corpId: string
}

/** Optional import behavior for an already linked approval. */
export interface TravelDingTalkImportOptions {
  readonly refreshAttachments?: boolean
}

/** Result of importing one DingTalk approval and its attachments. */
export interface TravelDingTalkImportView {
  readonly created: boolean
  readonly detail: TravelCaseDetail
  readonly attachmentCount: number
  readonly importedFiles: number
  readonly skippedFiles: number
  readonly extractedArchives: number
  readonly warnings: readonly string[]
}

/** XiaoBu attendance coverage for one case period; shown for reference only, not used by audit rules. */
export interface TravelAttendanceSummaryView {
  readonly employee: string
  readonly start: string
  readonly end: string
  readonly validDays: number
  readonly missingDays: number
  readonly missingDates: readonly string[]
  readonly leaveCount: number
  readonly travelCount: number
  readonly checkedAt: string
}

/** Stage of one pending DingTalk approval in the automatic batch pipeline. */
export type TravelBatchStage = 'queued' | 'import' | 'attendance' | 'audit' | 'done' | 'failed'

/** Lifecycle of the most recent automatic/manual batch. */
export type TravelBatchPhase = 'preparing' | 'running' | 'done' | 'failed'

/** One in-approval DingTalk travel approval and its batch audit outcome. */
export interface TravelBatchItemView {
  readonly connectorId: string
  readonly connectorLabel: string
  readonly instanceId: string
  readonly title: string
  readonly applicant: string
  readonly department: string
  readonly periodStart: string
  readonly periodEnd: string
  readonly claimedTotal: number | null
  readonly stage: TravelBatchStage
  readonly caseId: string | null
  readonly conclusion: TravelConclusion | null
  readonly estimatedAdjustment: number | null
  readonly estimatedPayable: number | null
  /** DingTalk deep link to the approval, when a corporate id is configured. */
  readonly link: string | null
  /** Latest deterministic finding list, used for the queue overview and summary workbook. */
  readonly findings: readonly TravelFinding[]
  /** Files with their workspace original paths, used for direct evidence opening. */
  readonly files: readonly TravelFileRecord[]
  readonly invoiceSummary: TravelInvoiceSummary | null
  readonly attendance: TravelAttendanceSummaryView | null
  readonly warnings: readonly string[]
  readonly error: string | null
  readonly runCreated: boolean
}

/** In-memory progress and result of the latest approval-queue batch. */
export interface TravelBatchState {
  readonly id: string
  readonly trigger: 'auto' | 'manual'
  /** DingTalk connector id scoped for this batch, or null for all configured companies. */
  readonly connectorId: string | null
  readonly phase: TravelBatchPhase
  readonly startedAt: string
  readonly finishedAt: string | null
  readonly total: number
  readonly completed: number
  readonly items: readonly TravelBatchItemView[]
  readonly error: string | null
  /** Latest workspace Excel summary path, or null when it was not generated. */
  readonly summaryPath: string | null
  readonly summaryError: string | null
}

/** Selected workspace directory and its latest generated audit summary. */
export interface TravelWorkspaceStatusView {
  readonly directory: string | null
  readonly exists: boolean
  readonly summaryPath: string | null
  readonly summaryUpdatedAt: string | null
}
