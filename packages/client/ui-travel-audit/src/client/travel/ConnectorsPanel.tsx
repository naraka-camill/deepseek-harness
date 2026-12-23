/** DingTalk approval list and XiaoBu attendance actions for the active travel audit case. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { amountText } from '../../domain.ts'
import type { TravelCaseDetail } from '../../domain.ts'
import type {
  TravelConnectorStatusView, TravelDingTalkApprovalView, TravelDingTalkImportView,
} from '../../shared.ts'
import {
  TravelAuditApiError, getTravelConnectorStatus, importTravelDingTalkApproval, listTravelDingTalkApprovals,
  syncTravelAttendance,
} from '../travel-api.ts'
import { DingTalkConnectorSettings } from './DingTalkConnectorSettings.tsx'
import css from './TravelWorkbenchPage.module.css'

const LOOKBACK_DAYS = 30

type Translator = PropsLocale<'travelAudit'>['t']

/** Props for the connectors tab. */
export interface ConnectorsPanelProps {
  readonly detail: TravelCaseDetail
  readonly busy: boolean
  readonly t: Translator
  readonly onImported: (result: TravelDingTalkImportView) => void
  readonly onCaseUpdated: (detail: TravelCaseDetail) => void
}

function failureCode(error: unknown): string {
  return error instanceof TravelAuditApiError ? error.code : 'unknown'
}

function approvalStatus(t: Translator, approval: TravelDingTalkApprovalView): string {
  if (approval.status === 'RUNNING') return t('connectors.status.running')
  if (approval.status === 'COMPLETED') return t('connectors.status.completed')
  if (approval.status === 'TERMINATED') return t('connectors.status.terminated')
  return t('connectors.unknownStatus', { status: approval.status })
}

function statusClass(approval: TravelDingTalkApprovalView): string | undefined {
  if (approval.status === 'COMPLETED') return css.approvalStatusDone
  if (approval.status === 'TERMINATED') return css.approvalStatusEnded
  return css.approvalStatusRunning
}

function failedNotice(t: Translator, message: string, code: string): ReactNode {
  return (
    <p className={css.connectorError} role="alert">
      <span>{message}</span> <code>{t('connectors.errorCode', { code })}</code>
    </p>
  )
}

/**
 * Load DingTalk approvals on demand, import one as a new case, and read XiaoBu attendance for display on the active case.
 * @param props - active case, busy state, translator, and case adoption callbacks.
 * @returns the external-data tab content.
 */
export function ConnectorsPanel({ detail, busy, t, onImported, onCaseUpdated }: ConnectorsPanelProps): ReactNode {
  const active = useRef(true)
  const [status, setStatus] = useState<TravelConnectorStatusView | null>(null)
  const [statusLoading, setStatusLoading] = useState(true)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [approvals, setApprovals] = useState<TravelDingTalkApprovalView[]>([])
  const [approvalsLoading, setApprovalsLoading] = useState(false)
  const [approvalsError, setApprovalsError] = useState<string | null>(null)
  const [importing, setImporting] = useState<string | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [attendanceBusy, setAttendanceBusy] = useState(false)
  const [attendanceError, setAttendanceError] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)

  useEffect(() => {
    active.current = true
    const requestStatus = { cancelled: false }
    void (async () => {
      setStatusLoading(true)
      setStatusError(null)
      try {
        const loaded = await getTravelConnectorStatus()
        if (!requestStatus.cancelled) setStatus(loaded)
      } catch (error) {
        if (!requestStatus.cancelled) setStatusError(failureCode(error))
      } finally {
        if (!requestStatus.cancelled) setStatusLoading(false)
      }
    })()
    return () => { requestStatus.cancelled = true; active.current = false }
  }, [])

  const refreshApprovals = useCallback(async (): Promise<void> => {
    setApprovalsLoading(true)
    setApprovalsError(null)
    try {
      const loaded = await listTravelDingTalkApprovals(LOOKBACK_DAYS)
      if (active.current) setApprovals(loaded)
    } catch (error) {
      if (active.current) setApprovalsError(failureCode(error))
    } finally {
      if (active.current) setApprovalsLoading(false)
    }
  }, [])

  useEffect(() => {
    if (status !== null && status.dingtalk.length > 0) void refreshApprovals()
  }, [status, refreshApprovals])

  useEffect(() => { setAttendanceError(null) }, [detail.case.id])

  const groups = useMemo(() => (status?.dingtalk ?? [])
    .map(connector => ({ ...connector, approvals: approvals.filter(approval => approval.connectorId === connector.id) }))
    .filter(group => group.approvals.length > 0), [status, approvals])

  const handleImport = async (approval: TravelDingTalkApprovalView): Promise<void> => {
    if (importing !== null) return
    setImporting(approval.instanceId)
    setImportError(null)
    try {
      const result = await importTravelDingTalkApproval(approval.connectorId, approval.instanceId)
      if (active.current) onImported(result)
    } catch (error) {
      if (active.current) setImportError(failureCode(error))
    } finally {
      if (active.current) setImporting(null)
    }
  }

  const hasAttendanceFacts = detail.facts.applicant.trim() !== ''
    && detail.facts.travelStart !== '' && detail.facts.travelEnd !== ''
  const attendance = detail.case.attendance ?? null

  const handleAttendance = async (): Promise<void> => {
    if (attendanceBusy) return
    setAttendanceBusy(true)
    setAttendanceError(null)
    try {
      const result = await syncTravelAttendance(detail.case.id)
      if (!active.current) return
      onCaseUpdated(result.detail)
    } catch (error) {
      if (active.current) setAttendanceError(failureCode(error))
    } finally {
      if (active.current) setAttendanceBusy(false)
    }
  }

  return (
    <div className={css.connectorsStack}>
      <section className={css.card} aria-label={t('connectors.dingtalkTitle')}>
        <div className={css.cardHead}>
          <div>
            <h2 className={css.sectionTitle}>{t('connectors.dingtalkTitle')}</h2>
            <p className={css.meta}>{t('connectors.dingtalkHint')}</p>
          </div>
          <div className={css.connectorTools}>
            <span className={css.metaChip}>{t('connectors.lookback', { days: LOOKBACK_DAYS })}</span>
            <button type="button" className={css.actionButton} aria-expanded={settingsOpen}
              onClick={() => { setSettingsOpen(open => !open) }}>
              {t('connectors.settingsConfigure')}
            </button>
            <button type="button" className={css.actionButton} disabled={statusLoading || approvalsLoading}
              onClick={() => { void refreshApprovals() }}>
              {approvalsLoading ? t('common.loading') : t('connectors.refresh')}
            </button>
          </div>
        </div>

        {settingsOpen && (
          <DingTalkConnectorSettings connectors={status?.dingtalk ?? []} t={t} onChanged={setStatus} />
        )}

        {statusLoading && <p className={css.statusText} role="status">{t('common.loading')}</p>}
        {statusError !== null && failedNotice(t, t('connectors.statusFailed'), statusError)}
        {status !== null && status.dingtalk.length === 0 && !settingsOpen && <p className={css.note}>{t('connectors.noDingtalk')}</p>}
        {approvalsError !== null && failedNotice(t, t('connectors.loadFailed'), approvalsError)}
        {importError !== null && failedNotice(t, t('connectors.importFailed'), importError)}
        {status !== null && status.dingtalk.length > 0 && !approvalsLoading && approvalsError === null && approvals.length === 0 && (
          <p className={css.note}>{t('connectors.none', { days: LOOKBACK_DAYS })}</p>
        )}

        {groups.map(group => (
          <section key={group.id} className={css.approvalGroup} aria-label={group.label}>
            <h3 className={css.subTitle}>{group.label} <span className={css.countBadge}>{group.approvals.length}</span></h3>
            <div className={css.connectorGrid}>
              {group.approvals.map(approval => (
                <article key={approval.instanceId} className={css.approvalCard}>
                  <div className={css.approvalTop}>
                    <h4 className={css.approvalTitle}>{approval.title || approval.instanceId}</h4>
                    <span className={clsx(css.approvalStatus, statusClass(approval))}>{approvalStatus(t, approval)}</span>
                  </div>
                  <dl className={css.approvalFields}>
                    <div><dt>{t('facts.applicant')}</dt><dd>{approval.applicant || '—'}</dd></div>
                    <div><dt>{t('facts.department')}</dt><dd>{approval.department || '—'}</dd></div>
                    <div><dt>{t('overview.purpose')}</dt><dd>{approval.purpose || '—'}</dd></div>
                    <div><dt>{t('overview.travelPeriod')}</dt><dd>{approval.periodStart === '' ? '—' : `${approval.periodStart} → ${approval.periodEnd}`}</dd></div>
                    <div><dt>{t('audit.claimed')}</dt><dd>{amountText(approval.claimedTotal)}</dd></div>
                  </dl>
                  <div className={css.approvalFooter}>
                    <span className={css.meta}>{t('connectors.attachments', { count: approval.attachmentCount })}</span>
                    <div className={css.approvalActions}>
                      {approval.link !== null && (
                        <a className={css.textLink} href={approval.link} target="_blank" rel="noopener noreferrer">
                          {t('connectors.openInDingtalk')}
                        </a>
                      )}
                      {approval.importedCaseId !== null ? (
                        <span className={css.badge}>{t('connectors.imported')}</span>
                      ) : (
                        <button type="button" className={css.actionButtonPrimary} disabled={importing !== null || busy}
                          onClick={() => { void handleImport(approval) }}>
                          {importing === approval.instanceId ? t('connectors.importing') : t('connectors.import')}
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          </section>
        ))}
      </section>

      <section className={css.card} aria-label={t('connectors.attendanceTitle')}>
        <div className={css.cardHead}>
          <div>
            <h2 className={css.sectionTitle}>{t('connectors.attendanceTitle')}</h2>
            <p className={css.meta}>{t('connectors.attendanceHint')}</p>
          </div>
          {status !== null && status.xiaobu !== null && <span className={css.metaChip}>{status.xiaobu.label}</span>}
        </div>
        {statusLoading && <p className={css.statusText} role="status">{t('common.loading')}</p>}
        {status !== null && status.xiaobu === null && <p className={css.note}>{t('connectors.attendanceUnavailable')}</p>}
        {status !== null && status.xiaobu !== null && (
          <>
            <div className={css.attendanceBar}>
              <button type="button" className={css.actionButtonPrimary} disabled={!hasAttendanceFacts || attendanceBusy || busy}
                onClick={() => { void handleAttendance() }}>
                {attendanceBusy ? t('connectors.attendanceSyncing') : t('connectors.attendanceSync')}
              </button>
              <span className={css.meta}>{detail.facts.applicant || '—'} · {detail.facts.travelStart || '—'} → {detail.facts.travelEnd || '—'}</span>
            </div>
            {!hasAttendanceFacts && <p className={css.warn}>{t('connectors.attendanceMissingFacts')}</p>}
            {attendanceError !== null && failedNotice(t, t('connectors.attendanceFailed'), attendanceError)}
            {attendance === null ? <p className={css.note}>{t('attendance.notFetched')}</p> : (
              <div className={css.attendanceSummary}>
                <p className={css.note}>{t('attendance.referenceOnly')}</p>
                <div className={css.attendanceStats}>
                  <span className={css.attendanceStat}>{t('attendance.punchedDaysValue', { count: attendance.validDays })}</span>
                  <span className={css.attendanceStat}>{t('attendance.missingDatesValue', {
                    dates: attendance.missingDates.length > 0 ? attendance.missingDates.join('、') : t('attendance.none'),
                  })}</span>
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  )
}
