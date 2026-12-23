/** Approval queue: explicitly run the DingTalk review workflow and present a finance-facing overview per approval. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { amountText, type TravelCaseSummary, type TravelConclusion, type TravelFileRecord, type TravelFinding } from '../../domain.ts'
import type { TravelBatchItemView, TravelBatchStage, TravelBatchState, TravelConnectorStatusView } from '../../shared.ts'
import { evidenceFile, workspacePathLabel } from '../../evidence.ts'
import type { TravelLocaleKey } from '../locales.ts'
import {
  TravelAuditApiError, getTravelBatchState, getTravelConnectorStatus, openTravelWorkspaceFile, openTravelWorkspaceSummary,
  startTravelBatch, travelWorkspaceFileUrl, travelWorkspaceSummaryUrl,
} from '../travel-api.ts'
import { DingTalkConnectorSettings } from './DingTalkConnectorSettings.tsx'
import css from './TravelWorkbenchPage.module.css'

const LOOKBACK_DAYS = 30
const POLL_INTERVAL_MS = 800
type QueueFilter = 'all' | 'passed' | 'review' | 'failed' | 'error'

const filterOrder: readonly QueueFilter[] = ['all', 'review', 'failed', 'passed', 'error']
const filterKey: Record<QueueFilter, TravelLocaleKey> = {
  all: 'queue.filter.all', passed: 'queue.filter.passed', review: 'queue.filter.review',
  failed: 'queue.filter.failed', error: 'queue.filter.error',
}
const conclusionKey: Record<TravelConclusion, TravelLocaleKey> = {
  passed: 'audit.conclusion.passed', failed: 'audit.conclusion.failed', 'needs-review': 'audit.conclusion.needs-review',
}
const conclusionClass: Record<TravelConclusion, string | undefined> = {
  passed: css.conclusionPassed, failed: css.conclusionFailed, 'needs-review': css.conclusionReview,
}
const stageKey: Record<TravelBatchStage, TravelLocaleKey> = {
  queued: 'queue.stage.queued', import: 'queue.stage.import', attendance: 'queue.stage.attendance',
  audit: 'queue.stage.audit', done: 'queue.stage.done', failed: 'queue.stage.failed',
}
type Translator = PropsLocale<'travelAudit'>['t']

/** Props for the landing approval queue. */
export interface QueuePanelProps {
  readonly t: Translator
  readonly cases: readonly TravelCaseSummary[]
  readonly onOpenCase: (id: string) => void
  readonly onRefreshCases: () => void
}

function errorCode(error: unknown): string {
  return error instanceof TravelAuditApiError ? error.code : 'unknown'
}

function timeText(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

/** Restrict one cached batch to the selected DingTalk company without starting any connector work.
 * @param items - all items from the last batch.
 * @param connectorId - selected connector id, or null for all companies.
 * @returns items visible for that scope.
 */
export function filterBatchItemsByScope(
  items: readonly TravelBatchItemView[], connectorId: string | null,
): readonly TravelBatchItemView[] {
  return connectorId === null ? items : items.filter(item => item.connectorId === connectorId)
}

function matchesFilter(item: TravelBatchItemView, filter: QueueFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'error') return item.stage === 'failed'
  if (item.stage !== 'done' || item.conclusion === null) return false
  if (filter === 'passed') return item.conclusion === 'passed'
  if (filter === 'review') return item.conclusion === 'needs-review'
  return item.conclusion === 'failed'
}

function evidenceFiles(finding: TravelFinding, files: readonly TravelFileRecord[]): TravelFileRecord[] {
  const matched = new Map<string, TravelFileRecord>()
  for (const evidence of finding.evidence) {
    const file = evidenceFile(evidence, files)
    if (file !== null) matched.set(file.id, file)
  }
  return [...matched.values()]
}

function IssueEvidence({ item, finding, t }: {
  readonly item: TravelBatchItemView
  readonly finding: TravelFinding
  readonly t: Translator
}): ReactNode {
  if (item.caseId === null) return null
  const links = evidenceFiles(finding, item.files).filter(file => file.workspacePath !== undefined && file.workspacePath !== null)
  if (links.length === 0) return null
  const shown = links.slice(0, 1)
  return (
    <div className={css.queueEvidence}>
      {shown.map(file => (
        <div key={file.id} className={css.queueEvidenceItem}>
          <a className={css.textLink} href={travelWorkspaceFileUrl(item.caseId as string, file.id)}
            target="_blank" rel="noreferrer"
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              void openTravelWorkspaceFile(item.caseId as string, file.id).catch(() => {
                window.open(travelWorkspaceFileUrl(item.caseId as string, file.id), '_blank', 'noopener,noreferrer')
              })
            }}>
            {t('queue.openOriginal')} · {file.name}
          </a>
          <code className={css.evidencePath} title={file.workspacePath ?? undefined}>
            {workspacePathLabel(file.workspacePath as string)}
          </code>
        </div>
      ))}
      {links.length > shown.length && <span className={css.meta}>{t('queue.moreOriginals', { count: links.length - shown.length })}</span>}
    </div>
  )
}

function QueueItem({ item, t, onOpenCase }: {
  readonly item: TravelBatchItemView
  readonly t: Translator
  readonly onOpenCase: (id: string) => void
}): ReactNode {
  const pending = item.stage === 'queued' || item.stage === 'import' || item.stage === 'attendance' || item.stage === 'audit'
  const label = pending || item.conclusion === null ? t(stageKey[item.stage]) : t(conclusionKey[item.conclusion])
  const badge = item.stage === 'failed' ? css.conclusionFailed
    : item.conclusion === null ? css.statusMuted : conclusionClass[item.conclusion]
  const counts = {
    pass: item.findings.filter(finding => finding.status === 'pass').length,
    fail: item.findings.filter(finding => finding.status === 'fail').length,
    manual: item.findings.filter(finding => finding.status === 'manual').length,
  }
  const issues = [
    ...item.findings.filter(finding => finding.status === 'fail').sort((left, right) => (right.impact ?? 0) - (left.impact ?? 0)),
    ...item.findings.filter(finding => finding.status === 'manual'),
  ]
  const shownIssues = issues.slice(0, 2)
  return (
    <article className={css.queueItem}>
      <div className={css.queueItemHead}>
        <div className={css.queueItemTitleRow}>
          <h3 className={css.queueItemTitle}>{item.title || item.instanceId}</h3>
          <span className={css.metaChip}>{item.connectorLabel}</span>
        </div>
        <span className={clsx(css.conclusionBadge, badge)}>{label}</span>
      </div>
      <dl className={css.queueFields}>
        <div><dt>{t('facts.applicant')}</dt><dd>{item.applicant || '—'}</dd></div>
        <div><dt>{t('facts.department')}</dt><dd>{item.department || '—'}</dd></div>
        <div><dt>{t('overview.travelPeriod')}</dt><dd>{item.periodStart === '' ? '—' : `${item.periodStart} → ${item.periodEnd}`}</dd></div>
        <div><dt>{t('audit.claimed')}</dt><dd>{amountText(item.claimedTotal)}</dd></div>
      </dl>
      {item.attendance !== null && (
        <div className={css.chipRow}>
          <span className={css.metaChip}>{t('attendance.punchedDaysValue', { count: item.attendance.validDays })}</span>
          <span className={css.meta}>{t('attendance.missingDatesValue', {
            dates: item.attendance.missingDates.length > 0
              ? item.attendance.missingDates.join('、') : t('attendance.none'),
          })}</span>
        </div>
      )}
      {item.stage === 'done' && item.findings.length > 0 && (
        <div className={css.queueOverview}>
          <div className={css.chipRow}>
            <span className={css.metaChip}>{t('audit.counts', counts)}</span>
            {item.invoiceSummary !== null && (
              <span className={css.metaChip}>{t('workbench.invoiceChip', { count: item.invoiceSummary.uniqueCount })}</span>
            )}
            {item.invoiceSummary !== null && item.invoiceSummary.total > 0 && (
              <span className={css.meta}>{t('queue.invoiceTotal', { amount: amountText(item.invoiceSummary.total) })}</span>
            )}
            {item.invoiceSummary !== null && item.invoiceSummary.unreadableCount > 0 && (
              <span className={css.metaChipWarn}>{t('queue.unreadableCount', { count: item.invoiceSummary.unreadableCount })}</span>
            )}
          </div>
          {shownIssues.length === 0 ? <p className={css.successNote}>{t('queue.noKeyIssues')}</p> : (
            <div className={css.queueIssues}>
              <h4 className={css.queueIssueHeading}>{t('queue.keyIssues')}</h4>
              <ul className={css.queueIssueList}>
                {shownIssues.map(finding => (
                  <li key={finding.id} className={finding.status === 'fail' ? css.queueIssueFail : css.queueIssueManual}>
                    <div className={css.queueIssueText}>
                      <span className={clsx(css.findingBadge, finding.status === 'fail' && css.findingBadgeFail,
                        finding.status === 'manual' && css.findingBadgeManual)}>
                        {t(`audit.filter.${finding.status}`)}
                      </span>
                      <span>{t(`finding.${finding.code}`, finding.params)}</span>
                    </div>
                    <IssueEvidence item={item} finding={finding} t={t} />
                  </li>
                ))}
              </ul>
              {issues.length > shownIssues.length && (
                <p className={css.meta}>{t('queue.moreIssues', { count: issues.length })}</p>
              )}
            </div>
          )}
        </div>
      )}
      <div className={css.queueItemFooter}>
        <div className={css.queueItemMeta}>
          {item.conclusion !== null && (
            <>
              <span className={css.meta}>{t('queue.adjustment', { amount: amountText(item.estimatedAdjustment) })}</span>
              <span className={css.meta}>{t('queue.payable', { amount: amountText(item.estimatedPayable) })}</span>
            </>
          )}
          {item.warnings.length > 0 && (
            <span className={css.metaChipWarn}>{t('queue.warningCount', { count: item.warnings.length })}</span>
          )}
        </div>
        {item.error !== null && <code className={css.queueItemError}>{item.error}</code>}
        {item.caseId !== null && (
          <button type="button" className={css.actionButton} onClick={() => { onOpenCase(item.caseId as string) }}>
            {t('queue.viewCase')}
          </button>
        )}
      </div>
    </article>
  )
}

/**
 * Landing view for the in-progress DingTalk queue. Nothing runs until the user chooses the workflow.
 * @param props - translator, local case summaries, and case navigation callbacks.
 * @returns workspace-aware batch controls, filters, and overview result cards.
 */
export function QueuePanel({ t, cases, onOpenCase, onRefreshCases }: QueuePanelProps): ReactNode {
  const [batch, setBatch] = useState<TravelBatchState | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [connectorStatus, setConnectorStatus] = useState<TravelConnectorStatusView | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const companies = connectorStatus?.dingtalk ?? []
  const [scope, setScope] = useState<string | null>(null)
  const [filter, setFilter] = useState<QueueFilter>('all')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const active = useRef(true)
  const notified = useRef<string | null>(null)
  const running = batch !== null && (batch.phase === 'preparing' || batch.phase === 'running')

  useEffect(() => {
    let cancelled = false
    void getTravelConnectorStatus()
      .then((status) => { if (!cancelled) setConnectorStatus(status) })
      .catch((_connectorLookupFailed: unknown) => { /* The selector remains usable with only the all-companies option. */ })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    active.current = true
    const request = { cancelled: false }
    void (async () => {
      try {
        const latest = await getTravelBatchState()
        if (!request.cancelled) {
          setBatch(latest)
          if (latest !== null) setScope(latest.connectorId ?? null)
        }
      } catch (error) {
        if (!request.cancelled) setLoadError(errorCode(error))
      } finally {
        if (!request.cancelled) setLoaded(true)
      }
    })()
    return () => { request.cancelled = true; active.current = false }
  }, [])

  const runBatch = useCallback(async (connectorId: string | null): Promise<void> => {
    setActionError(null)
    setStarting(true)
    try {
      const next = await startTravelBatch('manual', connectorId)
      if (active.current) { setBatch(next); setLoadError(null) }
    } catch (error) {
      if (active.current) setActionError(errorCode(error))
    } finally {
      if (active.current) setStarting(false)
    }
  }, [])

  useEffect(() => {
    if (!running) return
    let stopped = false
    let timer: number | undefined
    const tick = async (): Promise<void> => {
      try {
        const latest = await getTravelBatchState()
        if (stopped) return
        setBatch(latest)
        setLoadError(null)
        if (latest !== null && (latest.phase === 'preparing' || latest.phase === 'running')) {
          timer = window.setTimeout(() => { void tick() }, POLL_INTERVAL_MS)
        }
      } catch (error) {
        if (stopped) return
        setLoadError(errorCode(error))
        timer = window.setTimeout(() => { void tick() }, 2000)
      }
    }
    timer = window.setTimeout(() => { void tick() }, 250)
    return () => {
      stopped = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [running])

  useEffect(() => {
    if (batch === null || batch.phase !== 'done' || notified.current === batch.id) return
    notified.current = batch.id
    onRefreshCases()
  }, [batch, onRefreshCases])

  const batchItems = useMemo(() => batch?.items ?? [], [batch])
  // The selector always restricts the visible queue, including a cached previous batch; it never starts work by itself.
  const items = useMemo(() => filterBatchItemsByScope(batchItems, scope), [batchItems, scope])
  const counts = useMemo(() => ({
    all: items.length,
    passed: items.filter(item => matchesFilter(item, 'passed')).length,
    review: items.filter(item => matchesFilter(item, 'review')).length,
    failed: items.filter(item => matchesFilter(item, 'failed')).length,
    error: items.filter(item => matchesFilter(item, 'error')).length,
  }), [items])
  const filtered = useMemo(() => items.filter(item => matchesFilter(item, filter)), [items, filter])
  const queueCaseIds = useMemo(() => new Set(batchItems.map(item => item.caseId).filter((id): id is string => id !== null)), [batchItems])
  const otherCases = useMemo(() => cases.filter(item => !queueCaseIds.has(item.id)), [cases, queueCaseIds])
  const scopeMismatch = batch !== null && batch.connectorId !== scope
  const percent = batch === null ? 0 : batch.phase === 'preparing' ? 6
    : batch.total === 0 ? 100 : Math.round(batch.completed / batch.total * 100)
  const finishedAt = batch?.finishedAt ?? null
  const passRate = counts.all === 0 ? '—' : `${Math.round(counts.passed / counts.all * 100)}%`

  return (
    <div className={css.queueView}>
      <section className={css.queueHero} aria-label={t('queue.title')}>
        <div className={css.queueHeroHead}>
          <div>
            <h2 className={css.queueTitle}>{t('queue.title')}</h2>
            <p className={css.meta}>{t('queue.description')}</p>
          </div>
          <div className={css.queueActions}>
            <label className={css.queueCompany}>
              <span>{t('queue.company')}</span>
              <select className={css.queueCompanySelect} aria-label={t('queue.company')} value={scope ?? ''} disabled={running || starting}
                onChange={(event) => {
                  setScope(event.currentTarget.value === '' ? null : event.currentTarget.value)
                  setFilter('all')
                }}>
                <option value="">{t('queue.allCompanies')}</option>
                {companies.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
            <button type="button" className={css.actionButton} aria-expanded={settingsOpen}
              onClick={() => { setSettingsOpen(open => !open) }}>
              {t('connectors.settingsConfigure')}
            </button>
            <button type="button" className={css.actionButtonPrimary} disabled={running || starting}
              onClick={() => { void runBatch(scope) }}>
              {running || starting ? t('queue.syncing') : t('queue.syncNow')}
            </button>
          </div>
        </div>
        <div className={css.queueSubline}>
          <span className={css.meta}>{t('connectors.lookback', { days: LOOKBACK_DAYS })}</span>
          {finishedAt === null
            ? <span className={css.meta}>{t('queue.notRun')}</span>
            : <span className={css.meta}>{t('queue.lastSync', { time: timeText(finishedAt) })}</span>}
          {batch !== null && batch.phase === 'done' && (
            <span className={css.metaChip}>{t('queue.passRate', { rate: passRate })}</span>
          )}
        </div>
        {scopeMismatch && (
          <p className={css.meta} role="status">{t('queue.scopeHint')}</p>
        )}
        {running && (
          <div className={css.queueProgress} role="status">
            <span>{batch.phase === 'preparing' ? t('queue.preparing')
              : t('queue.progress', { completed: batch.completed, total: batch.total })}</span>
            <div className={css.queueProgressTrack} aria-hidden="true">
              <span style={{ width: `${percent}%` }} />
            </div>
          </div>
        )}
        {loadError !== null && (
          <p className={css.connectorError} role="alert">{t('queue.loadFailed')} <code>{t('connectors.errorCode', { code: loadError })}</code></p>
        )}
        {actionError !== null && (
          <p className={css.connectorError} role="alert">{t('queue.startFailed')} <code>{t('connectors.errorCode', { code: actionError })}</code></p>
        )}
        {batch !== null && batch.phase === 'failed' && (
          <p className={css.connectorError} role="alert">
            {t('queue.batchFailed')} <code>{t('connectors.errorCode', { code: batch.error ?? 'unknown' })}</code>
          </p>
        )}
        {!scopeMismatch && batch !== null && batch.phase === 'done' && batch.summaryPath !== null && (
          <p className={css.queueSummary} role="status">
            <a className={css.textLink} href={travelWorkspaceSummaryUrl()} target="_blank" rel="noreferrer"
              onClick={(event) => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                event.preventDefault()
                void openTravelWorkspaceSummary().catch(() => {
                  window.open(travelWorkspaceSummaryUrl(), '_blank', 'noopener,noreferrer')
                })
              }}>{t('queue.summaryLink')}</a>
            <code className={css.evidencePath}>{batch.summaryPath}</code>
          </p>
        )}
        {batch !== null && batch.phase === 'done' && batch.summaryError !== null && (
          <p className={css.connectorError} role="status">
            {batch.summaryError === 'workspace-not-configured'
              ? t('queue.summaryMissing') : t('queue.summaryFailed', { code: batch.summaryError })}
          </p>
        )}
        <div className={css.queueFilters} role="group" aria-label={t('queue.title')}>
          {filterOrder.map(item => (
            <button key={item} type="button" aria-pressed={filter === item}
              className={clsx(css.filterButton, filter === item && css.filterButtonActive)}
              onClick={() => { setFilter(item) }}>
              {t(filterKey[item])} ({counts[item]})
            </button>
          ))}
        </div>
      </section>

      {settingsOpen && (
        <DingTalkConnectorSettings connectors={companies} t={t} onChanged={setConnectorStatus} />
      )}

      {!loaded && <p className={css.statusText} role="status">{t('common.loading')}</p>}
      {loaded && items.length === 0 && !scopeMismatch && (
        <section className={css.queueEmpty}>
          <p className={css.note}>{running ? t('queue.preparing') : batch === null ? t('queue.notRun') : t('queue.empty')}</p>
        </section>
      )}
      {items.length > 0 && filtered.length === 0 && <p className={css.note}>{t('queue.noMatch')}</p>}
      {filtered.length > 0 && (
        <section className={css.queueList} aria-label={t('queue.title')}>
          {filtered.map(item => (
            <QueueItem key={`${item.connectorId}:${item.instanceId}`} item={item} t={t} onOpenCase={onOpenCase} />
          ))}
        </section>
      )}

      {otherCases.length > 0 && (
        <details className={css.queueOtherCases} open={items.length === 0}>
          <summary>{t('queue.otherCases', { count: otherCases.length })}</summary>
          <div className={css.queueOtherList}>
            {otherCases.map(item => (
              <button key={item.id} type="button" className={css.queueOtherItem} onClick={() => { onOpenCase(item.id) }}>
                <span className={css.queueOtherName}>{item.name}</span>
                <span className={css.meta}>{item.applicant || '—'} · {amountText(item.claimedTotal)}</span>
              </button>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}
