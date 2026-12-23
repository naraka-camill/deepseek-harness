/** Automatic queue for DingTalk approvals in progress: import, attendance sync, deterministic audit, no duplicate runs. */
import { randomUUID } from 'node:crypto'
import { runTravelAudit } from './engine.ts'
import { TravelAuditNotFound, type TravelAuditStore } from './store.ts'
import { TravelConnectorError } from './connectors.ts'
import { TravelWorkspaceError, type TravelWorkspaceService } from './workspace.ts'
import type {
  TravelAttendanceSummaryView, TravelBatchItemView, TravelBatchState, TravelDingTalkApprovalView,
  TravelDingTalkImportOptions, TravelDingTalkImportView,
} from '../shared.ts'
import type { TravelCaseDetail } from '../domain.ts'

const LOOKBACK_DAYS = 30

function failureCode(error: unknown): string {
  if (error instanceof TravelConnectorError) return error.code
  if (error instanceof TravelAuditNotFound) return `${error.kind}-not-found`
  if (error instanceof TravelWorkspaceError) return error.code
  return 'unexpected-error'
}

function queuedItem(approval: TravelDingTalkApprovalView): TravelBatchItemView {
  return {
    connectorId: approval.connectorId, connectorLabel: approval.connectorLabel, instanceId: approval.instanceId,
    title: approval.title, applicant: approval.applicant, department: approval.department,
    periodStart: approval.periodStart, periodEnd: approval.periodEnd, claimedTotal: approval.claimedTotal,
    stage: 'queued', caseId: null, conclusion: null, estimatedAdjustment: null, estimatedPayable: null, link: approval.link,
    findings: [], files: [], invoiceSummary: null, attendance: null, warnings: [], error: null, runCreated: false,
  }
}

type ItemPatch = Partial<Pick<TravelBatchItemView,
  'stage' | 'caseId' | 'conclusion' | 'estimatedAdjustment' | 'estimatedPayable' | 'attendance' | 'findings' | 'files' |
  'invoiceSummary' | 'warnings' | 'error' | 'runCreated'>>

/** Connector operations the queue needs; allows deterministic tests without network. */
export interface TravelBatchConnectorSource {
  listDingTalkApprovals(days?: number): Promise<TravelDingTalkApprovalView[]>
  importDingTalkApproval(
    connectorId: string, instanceId: string, options?: TravelDingTalkImportOptions,
  ): Promise<TravelDingTalkImportView>
  syncAttendance(caseId: string): Promise<{ detail: TravelCaseDetail; attendance: TravelAttendanceSummaryView }>
}

/** Run one in-memory background batch at a time over DingTalk approvals whose status is RUNNING. */
export class TravelBatchService {
  private state: TravelBatchState | null = null
  private job: Promise<void> | null = null

  /**
   * @param store - durable travel audit store.
   * @param connectors - DingTalk and XiaoBu connector service.
   * @param workspace - optional classified-attachment mirror and Excel summary writer.
   */
  constructor(
    private readonly store: TravelAuditStore, private readonly connectors: TravelBatchConnectorSource,
    private readonly workspace?: TravelWorkspaceService,
  ) {}

  /** Latest batch snapshot, or null before the first batch. @returns current state. */
  getState(): TravelBatchState | null {
    return this.state
  }

  private update(patch: Partial<Pick<TravelBatchState, 'phase' | 'finishedAt' | 'total' | 'completed' | 'items' | 'error' | 'summaryPath' | 'summaryError'>>): void {
    if (this.state === null) return
    this.state = { ...this.state, ...patch }
  }

  private updateItem(index: number, patch: ItemPatch): void {
    if (this.state === null) return
    const items = this.state.items.map((item, at) => at === index ? { ...item, ...patch } : item)
    this.state = { ...this.state, items }
  }

  /**
   * Start a batch unless one is already preparing/running. Network work continues in the background.
   * @param trigger - automatic UI timer or explicit user action.
   * @param connectorId - restrict to one DingTalk connector, or null for all configured companies.
   * @returns the new or already-running batch snapshot.
   */
  start(trigger: 'auto' | 'manual', connectorId: string | null = null): TravelBatchState {
    if (this.state !== null && (this.state.phase === 'preparing' || this.state.phase === 'running') && this.job !== null) {
      return this.state
    }
    const state: TravelBatchState = {
      id: randomUUID(), trigger, connectorId, phase: 'preparing', startedAt: new Date().toISOString(), finishedAt: null,
      total: 0, completed: 0, items: [], error: null, summaryPath: null, summaryError: null,
    }
    this.state = state
    this.job = this.run(state).catch((error: unknown) => {
      if (this.state?.id === state.id) {
        this.update({ phase: 'failed', error: failureCode(error), finishedAt: new Date().toISOString() })
      }
    }).finally(() => { this.job = null })
    return state
  }

  /** Wait for the current background batch to settle. @returns the final state. */
  async waitForIdle(): Promise<TravelBatchState | null> {
    await this.job
    return this.state
  }

  private async run(initial: TravelBatchState): Promise<void> {
    const all = await this.connectors.listDingTalkApprovals(LOOKBACK_DAYS)
    if (this.state?.id !== initial.id) return
    const approvals = all.filter(approval => approval.status === 'RUNNING'
      && (initial.connectorId === null || approval.connectorId === initial.connectorId))
    const items = approvals.map(queuedItem)
    this.update({ phase: 'running', total: items.length, completed: 0, items })
    for (let index = 0; index < approvals.length; index++) {
      const approval = approvals[index] as TravelDingTalkApprovalView
      await this.process(approval, index)
      if (this.state.id !== initial.id) return
      this.update({ completed: index + 1 })
    }
    await this.writeSummary(initial)
    if (this.state.id === initial.id) this.update({ phase: 'done', finishedAt: new Date().toISOString() })
  }

  private async writeSummary(initial: TravelBatchState): Promise<void> {
    if (this.workspace === undefined || this.state === null || this.state.id !== initial.id) return
    if (this.workspace.getStatus().directory === null) {
      this.update({ summaryError: 'workspace-not-configured' })
      return
    }
    try {
      const summaryPath = await this.workspace.writeBatchSummary(this.state)
      if (this.state.id === initial.id) this.update({ summaryPath, summaryError: null })
    } catch (error) {
      if (this.state.id === initial.id) this.update({ summaryError: failureCode(error) })
    }
  }

  private async process(approval: TravelDingTalkApprovalView, index: number): Promise<void> {
    let caseId = approval.importedCaseId
    const warnings: string[] = []
    try {
      this.updateItem(index, { stage: 'import' })
      if (caseId === null) {
        const imported = await this.connectors.importDingTalkApproval(approval.connectorId, approval.instanceId)
        caseId = imported.detail.case.id
        warnings.push(...imported.warnings)
      }
      this.updateItem(index, { stage: 'attendance', caseId, warnings })
      let detail: TravelCaseDetail | undefined = this.store.getCase(caseId)
      if (detail === undefined) throw new TravelAuditNotFound('case', caseId)
      if (approval.importedCaseId !== null && detail.case.files.length === 0 && approval.attachmentCount > 0) {
        try {
          const retried = await this.connectors.importDingTalkApproval(
            approval.connectorId, approval.instanceId, { refreshAttachments: true },
          )
          detail = retried.detail
          caseId = detail.case.id
          warnings.push(...retried.warnings)
          this.updateItem(index, { caseId, warnings })
        } catch (error) {
          warnings.push(failureCode(error))
        }
      }
      if (approval.createdAt !== '' && detail.case.approvalCreatedAt !== approval.createdAt) {
        detail = this.store.setApprovalCreatedAt(caseId, approval.createdAt)
      }
      const reparsed = await this.store.reextractCase(caseId)
      if (reparsed !== undefined) detail = reparsed
      if (detail.case.attendance === undefined || detail.case.attendance === null) {
        try {
          const synced = await this.connectors.syncAttendance(caseId)
          detail = synced.detail
        } catch (error) {
          warnings.push(failureCode(error))
        }
      }
      this.updateItem(index, { stage: 'audit', warnings })
      const latest = this.store.listRuns(caseId)[0] ?? null
      const probe = runTravelAudit(detail.case, this.store.getStandard(), 'queue-probe', new Date().toISOString())
      let run = latest
      let runCreated = false
      if (latest === null || latest.inputDigest !== probe.inputDigest) {
        run = this.store.runAudit(caseId)
        runCreated = true
      }
      if (this.workspace !== undefined && this.workspace.getStatus().directory !== null) {
        try {
          detail = this.workspace.exportCase(detail).detail
        } catch (error) {
          warnings.push(failureCode(error))
        }
      }
      this.updateItem(index, {
        stage: 'done', caseId, conclusion: run?.conclusion ?? null,
        estimatedAdjustment: run?.estimatedAdjustment ?? null, estimatedPayable: run?.estimatedPayable ?? null,
        findings: run?.findings ?? [], files: detail.case.files, invoiceSummary: run?.invoiceSummary ?? null,
        attendance: detail.case.attendance ?? null, warnings, error: null, runCreated,
      })
    } catch (error) {
      this.updateItem(index, { stage: 'failed', ...(caseId === null ? {} : { caseId }), warnings, error: failureCode(error) })
    }
  }
}
