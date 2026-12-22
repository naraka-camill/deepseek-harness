/** Deterministic audit result panel: conclusion, findings, digests, steps, and immutable run history. */
import type { ReactNode } from 'react'
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  amountText, type TravelAuditRun, type TravelConclusion, type TravelFileRecord, type TravelFindingStatus,
} from '../../domain.ts'
import { EvidenceLinks } from './EvidenceLinks.tsx'
import type { TravelLocaleKey } from '../locales.ts'
import css from './TravelWorkbenchPage.module.css'

/** Findings filter selected in the result panel. */
export type FindingFilter = 'all' | TravelFindingStatus

const conclusionKey: Record<TravelConclusion, TravelLocaleKey> = {
  passed: 'audit.conclusion.passed', failed: 'audit.conclusion.failed', 'needs-review': 'audit.conclusion.needs-review',
}

const conclusionClass: Record<TravelConclusion, string | undefined> = {
  passed: css.conclusionPassed, failed: css.conclusionFailed, 'needs-review': css.conclusionReview,
}

function timeText(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

const filters: readonly FindingFilter[] = ['all', 'fail', 'manual', 'pass']

/** Props of the audit result panel. */
export interface AuditPanelProps {
  readonly runs: readonly TravelAuditRun[]
  readonly files: readonly TravelFileRecord[]
  readonly selectedRunId: string | null
  readonly filter: FindingFilter
  readonly t: PropsLocale<'travelAudit'>['t']
  readonly onSelectRun: (id: string) => void
  readonly onFilterChange: (filter: FindingFilter) => void
}

/**
 * Render the selected run's conclusion and findings, with digests and immutable run history in a side rail.
 * @param props - run list, selection/filter state, translator, and callbacks.
 * @returns the audit result section.
 */
export function AuditPanel({
  runs, files, selectedRunId, filter, t, onSelectRun, onFilterChange,
}: AuditPanelProps): ReactNode {
  const selectedRun = runs.find(run => run.id === selectedRunId) ?? runs[0] ?? null
  const counts = {
    pass: selectedRun?.findings.filter(finding => finding.status === 'pass').length ?? 0,
    fail: selectedRun?.findings.filter(finding => finding.status === 'fail').length ?? 0,
    manual: selectedRun?.findings.filter(finding => finding.status === 'manual').length ?? 0,
  }
  const filteredFindings = selectedRun?.findings.filter(finding => filter === 'all' || finding.status === filter) ?? []

  return (
    <div className={css.auditLayout}>
      <section className={css.auditCard} aria-label={t('audit.title')}>
        <div className={css.cardHead}>
          <div>
            <h2 className={css.sectionTitle}>{t('audit.title')}</h2>
            <p className={css.meta}>{t('audit.description')}</p>
          </div>
          <span className={css.badge}>{t('audit.workflowBadge')}</span>
        </div>
        {selectedRun === null ? <p className={css.note}>{t('audit.empty')}</p> : (
          <div className={css.auditResult}>
            <div className={css.resultHead}>
              <span className={clsx(css.conclusionBadge, conclusionClass[selectedRun.conclusion])}>
                {t(conclusionKey[selectedRun.conclusion])}
              </span>
              <span className={css.meta}>{t('audit.counts', counts)}</span>
            </div>
            <dl className={css.metrics}>
              <div><dt>{t('audit.claimed')}</dt><dd>{amountText(selectedRun.claimedTotal)}</dd></div>
              <div><dt>{t('audit.adjustment')}</dt><dd>{amountText(selectedRun.estimatedAdjustment)}</dd></div>
              <div><dt>{t('audit.payable')}</dt><dd>{amountText(selectedRun.estimatedPayable)}</dd></div>
            </dl>
            <p className={css.note}>{t('audit.provisional')}</p>

            <h3 className={css.subTitle}>{t('audit.findings')}</h3>
            <div className={css.filterRow} role="group" aria-label={t('audit.findings')}>
              {filters.map((item) => {
                const count = item === 'all' ? counts.pass + counts.fail + counts.manual : counts[item]
                return (
                  <button key={item} type="button" aria-pressed={filter === item}
                    className={clsx(css.filterButton, filter === item && css.filterButtonActive)}
                    onClick={() => { onFilterChange(item) }}>
                    {t(`audit.filter.${item}`)} ({count})
                  </button>
                )
              })}
            </div>
            {filteredFindings.length === 0 ? <p className={css.note}>{t('audit.noFindingsForFilter')}</p> : (
              <ul className={css.findingsList}>
                {filteredFindings.map(finding => (
                  <li key={finding.id} className={clsx(css.finding, finding.status === 'fail' && css.findingFail,
                    finding.status === 'manual' && css.findingManual, finding.status === 'pass' && css.findingPass)}>
                    <div className={css.findingMain}>
                      <span className={clsx(css.findingBadge, finding.status === 'fail' && css.findingBadgeFail,
                        finding.status === 'manual' && css.findingBadgeManual, finding.status === 'pass' && css.findingBadgePass)}>
                        {t(`audit.filter.${finding.status}`)}
                      </span>
                      <span className={css.findingText}>{t(`finding.${finding.code}`, finding.params)}</span>
                    </div>
                    {finding.impact !== null && (
                      <p className={css.impact}>{t('audit.impact', { amount: amountText(finding.impact) })}</p>
                    )}
                    {finding.evidence.length > 0 && (
                      <EvidenceLinks evidence={finding.evidence} files={files} caseId={selectedRun.caseId} t={t} />
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {selectedRun !== null && (
        <aside className={css.auditAside}>
          <section className={css.card} aria-label={t('audit.runDetails')}>
            <h3 className={css.subTitle}>{t('audit.runDetails')}</h3>
            <p className={css.digest}>
              {t('audit.digest', { input: selectedRun.inputDigest.slice(0, 12), output: selectedRun.outputDigest.slice(0, 12) })}
            </p>
            <p className={css.note}>{t('audit.unchangedHint')}</p>
            <details className={css.details}>
              <summary>{t('audit.steps')}</summary>
              <ol className={css.stepsList}>
                {selectedRun.steps.map(step => (
                  <li key={step.id} title={step.outputDigest}>
                    <span>{t(`audit.step.${step.id}`)}</span><code>{step.outputDigest.slice(0, 12)}</code>
                  </li>
                ))}
              </ol>
            </details>
          </section>
          <section className={css.card} aria-label={t('audit.history')}>
            <h3 className={css.subTitle}>{t('audit.history')}</h3>
            {runs.length === 0 ? <p className={css.note}>{t('audit.historyEmpty')}</p> : (
              <div className={css.historyList}>
                {runs.map((run) => {
                  const time = timeText(run.createdAt)
                  return (
                    <button key={run.id} type="button"
                      className={clsx(css.historyItem, run.id === selectedRun.id && css.historyItemActive)}
                      aria-label={t('audit.selectRun', { time })} aria-current={run.id === selectedRun.id ? 'true' : undefined}
                      onClick={() => { onSelectRun(run.id) }}>
                      <span className={clsx(css.historyDot, conclusionClass[run.conclusion])} aria-hidden="true" />
                      <span>{t('audit.historyLabel', { conclusion: t(conclusionKey[run.conclusion]), time })}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </section>
        </aside>
      )}
    </div>
  )
}
