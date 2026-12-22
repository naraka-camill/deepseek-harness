/** Compact overview of a case: latest conclusion, effective facts, standards row, and material coverage. */
import { useMemo, type ReactNode } from 'react'
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  amountText, standardFlags,
  type TravelAuditRun, type TravelCaseDetail, type TravelClaimAmounts, type TravelConclusion,
  type TravelFileKind, type TravelInvoiceRecord, type TravelInvoiceSummary,
} from '../../domain.ts'
import type { TravelLocaleKey } from '../locales.ts'
import { EvidenceLinks } from './EvidenceLinks.tsx'
import css from './TravelWorkbenchPage.module.css'

/** Workbench sections shown with the top tab bar. */
export type WorkbenchTab = 'overview' | 'facts' | 'materials' | 'audit' | 'connectors'

const conclusionKey: Record<TravelConclusion, TravelLocaleKey> = {
  passed: 'audit.conclusion.passed', failed: 'audit.conclusion.failed', 'needs-review': 'audit.conclusion.needs-review',
}

const conclusionClass: Record<TravelConclusion, string | undefined> = {
  passed: css.conclusionPassed, failed: css.conclusionFailed, 'needs-review': css.conclusionReview,
}

const fileKinds: readonly TravelFileKind[] = [
  'claim', 'invoice', 'toll-summary', 'payment', 'approval', 'other', 'unclassified',
]

const amountFields: readonly { key: keyof TravelClaimAmounts; label: TravelLocaleKey }[] = [
  { key: 'oilSubsidy', label: 'facts.oilSubsidy' },
  { key: 'carAllowance', label: 'facts.carAllowance' },
  { key: 'accommodation', label: 'facts.accommodation' },
  { key: 'toll', label: 'facts.toll' },
  { key: 'meal', label: 'facts.meal' },
  { key: 'transportSubsidy', label: 'facts.transportSubsidy' },
  { key: 'transportTickets', label: 'facts.transportTickets' },
  { key: 'parking', label: 'facts.parking' },
  { key: 'other', label: 'facts.other' },
]

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function standardValue(numeric: number | null, raw: string): string {
  return numeric !== null ? amountText(numeric) : raw.trim() === '' ? '—' : raw.trim()
}

function timeText(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function summarizeInvoiceRecords(detail: TravelCaseDetail): TravelInvoiceSummary {
  const counted = new Map<string, TravelInvoiceRecord>()
  for (const invoice of detail.case.invoices) {
    if (invoice.total === null) continue
    const key = invoice.invoiceNo?.trim() || `record:${invoice.id}`
    if (!counted.has(key)) counted.set(key, invoice)
  }
  const accommodation = round2([...counted.values()].filter(invoice => invoice.category === 'accommodation')
    .reduce((total, invoice) => total + (invoice.total ?? 0), 0))
  const tollRecords = round2([...counted.values()].filter(invoice => invoice.category === 'toll')
    .reduce((total, invoice) => total + (invoice.total ?? 0), 0))
  const transport = round2([...counted.values()].filter(invoice => invoice.category === 'transport')
    .reduce((total, invoice) => total + (invoice.total ?? 0), 0))
  const parking = round2([...counted.values()].filter(invoice => invoice.category === 'parking')
    .reduce((total, invoice) => total + (invoice.total ?? 0), 0))
  const other = round2([...counted.values()].filter(invoice => invoice.category === 'other')
    .reduce((total, invoice) => total + (invoice.total ?? 0), 0))
  const summaryMax = Math.max(0, ...detail.case.files.flatMap(file => (
    file.kind === 'toll-summary' && typeof file.summaryTotal === 'number' ? [file.summaryTotal] : []
  )))
  const toll = round2(Math.max(tollRecords, summaryMax))
  const invoiceFileIds = new Set(detail.case.invoices.map(invoice => invoice.fileId))
  const unreadable = detail.case.invoices.filter(invoice => invoice.total === null).length
    + detail.case.files.filter(file => file.kind === 'invoice' && !invoiceFileIds.has(file.id)).length
  return {
    invoiceCount: detail.case.invoices.length, uniqueCount: counted.size, unreadableCount: unreadable,
    total: round2(accommodation + toll + transport + parking + other),
    accommodation, toll, transport, parking, other,
  }
}

/** Props of the overview tab. */
export interface OverviewPanelProps {
  readonly detail: TravelCaseDetail
  readonly runs: readonly TravelAuditRun[]
  readonly t: PropsLocale<'travelAudit'>['t']
  readonly onOpenTab: (tab: Exclude<WorkbenchTab, 'overview'>) => void
  readonly onViewResult: () => void
}

/**
 * Render the overview tab: latest audit summary, effective facts and standard notes, materials coverage.
 * @param props - current case, run history, translator, and navigation callbacks.
 * @returns the overview tab content.
 */
export function OverviewPanel({ detail, runs, t, onOpenTab, onViewResult }: OverviewPanelProps): ReactNode {
  const facts = detail.facts
  const row = detail.standardRow
  const latestRun = runs[0] ?? null
  const flags = standardFlags(row)
  const counts = {
    pass: latestRun?.findings.filter(finding => finding.status === 'pass').length ?? 0,
    fail: latestRun?.findings.filter(finding => finding.status === 'fail').length ?? 0,
    manual: latestRun?.findings.filter(finding => finding.status === 'manual').length ?? 0,
  }
  const reviewFindings = latestRun === null ? [] : [
    ...latestRun.findings.filter(finding => finding.status === 'fail'),
    ...latestRun.findings.filter(finding => finding.status === 'manual'),
  ].slice(0, 3)
  const manualFindings = latestRun?.findings.filter(finding => finding.status === 'manual') ?? []
  const invoiceSummary = useMemo(() => summarizeInvoiceRecords(detail), [detail])
  const fileCounts = useMemo(() => fileKinds.map(kind => ({
    kind, count: detail.case.files.filter(file => file.kind === kind).length,
  })).filter(item => item.count > 0), [detail.case.files])
  const warnings = useMemo(() => [...new Set(detail.case.files.flatMap(file => file.warnings ?? []))], [detail.case.files])
  const standardSummary = row === null ? null : t('facts.standardMatched', {
    row: String(row.sourceRow), name: row.name, department: row.department || '—',
    accommodation: standardValue(row.accommodation, row.accommodationRaw),
    transport: standardValue(row.transport, row.transportRaw),
    meal: standardValue(row.meal, row.mealRaw),
    resident: row.resident || '—',
  })

  return (
    <div className={css.overviewStack}>
      <section className={css.card} aria-label={t('overview.summaryTitle')}>
        <div className={css.cardHead}>
          <div>
            <h2 className={css.sectionTitle}>{t('overview.summaryTitle')}</h2>
            <p className={css.meta}>{t('overview.summaryHint')}</p>
          </div>
          {latestRun !== null && <span className={css.meta}>{t('overview.latestRunAt', { time: timeText(latestRun.createdAt) })}</span>}
        </div>
        {latestRun === null ? (
          <div className={css.overviewHero}>
            <p className={css.note}>{t('overview.noRun')}</p>
            <p className={css.meta}>{t('overview.noRunHint')}</p>
            <div className={css.actionRow}>
              <button type="button" className={css.actionButton} onClick={() => { onOpenTab('facts') }}>{t('overview.editFacts')}</button>
              <button type="button" className={css.actionButton} onClick={() => { onOpenTab('materials') }}>{t('overview.viewMaterials')}</button>
            </div>
          </div>
        ) : (
          <div className={css.overviewHero}>
            <div className={css.resultHead}>
              <span className={clsx(css.conclusionBadge, conclusionClass[latestRun.conclusion])}>
                {t(conclusionKey[latestRun.conclusion])}
              </span>
              <span className={css.meta}>{t('audit.counts', counts)}</span>
            </div>
            <dl className={css.metrics}>
              <div><dt>{t('audit.claimed')}</dt><dd>{amountText(latestRun.claimedTotal)}</dd></div>
              <div><dt>{t('audit.adjustment')}</dt><dd>{amountText(latestRun.estimatedAdjustment)}</dd></div>
              <div><dt>{t('audit.payable')}</dt><dd>{amountText(latestRun.estimatedPayable)}</dd></div>
            </dl>
            <p className={css.note}>{t('audit.provisional')}</p>
            {reviewFindings.length > 0 ? (
              <ul className={css.overviewList}>
                {reviewFindings.map(finding => (
                  <li key={finding.id} className={finding.status === 'fail' ? css.overviewListFail : css.overviewListManual}>
                    <span>{t(`finding.${finding.code}`, finding.params)}</span>
                    <EvidenceLinks evidence={finding.evidence} files={detail.case.files}
                      caseId={detail.case.id} t={t} showLabel={false} maxLinks={1} />
                  </li>
                ))}
              </ul>
            ) : <p className={css.successNote}>{t('overview.allClear')}</p>}
            <div className={css.actionRow}>
              <button type="button" className={css.actionButton} onClick={onViewResult}>{t('overview.viewResult')}</button>
            </div>
          </div>
        )}
      </section>

      <div className={css.overviewGrid}>
        <section className={css.card} aria-label={t('overview.factsTitle')}>
          <div className={css.cardHead}>
            <div>
              <h2 className={css.sectionTitle}>{t('overview.factsTitle')}</h2>
              <p className={css.meta}>{t('overview.factsHint')}</p>
            </div>
            <button type="button" className={css.actionButton} onClick={() => { onOpenTab('facts') }}>
              {t('overview.editFacts')}
            </button>
          </div>
          <dl className={css.factGrid}>
            <div><dt>{t('facts.applicant')}</dt><dd>{facts.applicant || '—'}</dd></div>
            <div><dt>{t('facts.department')}</dt><dd>{facts.department || '—'}</dd></div>
            <div><dt>{t('overview.travelPeriod')}</dt><dd>{facts.travelStart || '—'} → {facts.travelEnd || '—'}</dd></div>
            <div><dt>{t('overview.purpose')}</dt><dd>{detail.case.claim?.purpose || '—'}</dd></div>
            <div><dt>{t('facts.nights')}</dt><dd>{facts.nights ?? '—'}</dd></div>
            <div><dt>{t('facts.claimKm')}</dt><dd>{facts.claimKm ?? '—'}</dd></div>
            <div><dt>{t('facts.approvalKm')}</dt><dd>{facts.approvalKm ?? '—'}</dd></div>
            <div><dt>{t('facts.approvalTotal')}</dt><dd>{facts.approvalTotal ?? '—'}</dd></div>
            <div><dt>{t('attendance.punchedDays')}</dt><dd>{detail.case.attendance ? detail.case.attendance.validDays : '—'}</dd></div>
            <div><dt>{t('attendance.missingDates')}</dt><dd>{detail.case.attendance
              ? detail.case.attendance.missingDates.length > 0
                ? detail.case.attendance.missingDates.join('、') : t('attendance.none')
              : '—'}</dd></div>
          </dl>
          <p className={css.meta}>{t('attendance.referenceOnly')}</p>

          <div className={css.subSection}>
            <h3 className={css.subTitle}>{t('overview.amountsTitle')}</h3>
            <div className={css.amountSummaryGrid}>
              {amountFields.map(field => (
                <div key={field.key} className={css.amountSummary}>
                  <span>{t(field.label)}</span><strong>{amountText(facts.amounts[field.key])}</strong>
                </div>
              ))}
            </div>
          </div>

          <div className={css.subSection}>
            <h3 className={css.subTitle}>{t('overview.standardTitle')}</h3>
            {row === null ? <p className={css.warn}>{t('facts.standardUnmatched')}</p> : (
              <>
                <p className={css.successNote}>{standardSummary}</p>
                <div className={css.chipRow}>
                  {flags.oilRatePerKm !== null && (
                    <span className={css.metaChip}>{t('overview.oilRate', { value: String(flags.oilRatePerKm) })}</span>
                  )}
                  <span className={css.metaChip}>
                    {flags.ladderCarAllowance ? t('overview.carLadder') : flags.carAllowanceMonthly !== null
                      ? t('overview.carFixed', { value: String(flags.carAllowanceMonthly) }) : t('overview.carNone')}
                  </span>
                  <span className={css.metaChip}>
                    {flags.monthlyCap !== null ? t('overview.monthlyCap', { value: String(flags.monthlyCap) }) : t('overview.monthlyCapNone')}
                  </span>
                  {flags.hasAccommodationSurcharge && <span className={css.warnPill}>{t('overview.surcharge')}</span>}
                </div>
                <details className={css.details}>
                  <summary>{t('overview.notes')}</summary>
                  <p className={css.notesText}>{row.notes || '—'}</p>
                </details>
              </>
            )}
          </div>
        </section>

        <section className={css.card} aria-label={t('overview.materialsTitle')}>
          <div className={css.cardHead}>
            <div>
              <h2 className={css.sectionTitle}>{t('overview.materialsTitle')}</h2>
              <p className={css.meta}>{t('overview.materialsHint')}</p>
            </div>
            <button type="button" className={css.actionButton} onClick={() => { onOpenTab('materials') }}>
              {t('overview.viewMaterials')}
            </button>
          </div>
          <div className={css.chipRow}>
            {fileCounts.map(item => (
              <span key={item.kind} className={css.metaChip}>{t(`materials.kind.${item.kind}`)} {item.count}</span>
            ))}
          </div>
          <p className={css.meta}>{t('overview.invoiceReadable', { count: invoiceSummary.uniqueCount })}</p>
          <p className={css.meta}>{t('overview.invoiceTotal', { amount: amountText(invoiceSummary.total) })}</p>
          <p className={css.meta}>{t('overview.invoiceUnreadable', { count: invoiceSummary.unreadableCount })}</p>
          <p className={css.meta}>{t('overview.byCategory')}</p>
          <div className={css.chipRow}>
            {(['accommodation', 'toll', 'transport', 'parking', 'other'] as const).map(category => (
              <span key={category} className={css.metaChip}>
                {t(`invoices.category.${category}`)} {amountText(invoiceSummary[category])}
              </span>
            ))}
          </div>
          <div className={css.subSection}>
            <h3 className={css.subTitle}>{t('overview.warningsTitle')}</h3>
            {warnings.length === 0 ? <p className={css.note}>{t('overview.noWarnings')}</p> : (
              <ul className={css.overviewList}>
                {warnings.map(warning => <li key={warning} className={css.overviewListManual}>{t(`warnings.${warning}`)}</li>)}
              </ul>
            )}
          </div>
          <div className={css.subSection}>
            <h3 className={css.subTitle}>{t('overview.manualChecks')}</h3>
            {manualFindings.length === 0 ? <p className={css.note}>{t('overview.noManualChecks')}</p> : (
              <ul className={css.overviewList}>
                {manualFindings.slice(0, 4).map(finding => (
                  <li key={finding.id} className={css.overviewListManual}>{t(`finding.${finding.code}`, finding.params)}</li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
