/** Deterministic CAD quotation workflow panel: instruction, run, digest steps, priced lines, and annotated DXF download. */
import { useEffect, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CadCaseDetail } from '../../domain.ts'
import type { CadWorkflowRun } from '../../workflow.ts'
import { CadQuotationApiError, cadWorkflowAnnotationPath, listCadWorkflowRuns, runCadWorkflow } from './cad-api.ts'
import css from './CadWorkbenchPage.module.css'

/** Props of the run panel. The parent supplies the active case and adopts refreshed detail after a run. */
export interface CadWorkflowPanelProps {
  readonly caseId: string
  readonly hasDrawing: boolean
  readonly t: PropsLocale<'cadQuotation'>['t']
  readonly onApplied: (detail: CadCaseDetail) => void
}

function digestText(digest: string): string {
  return digest.slice(0, 12)
}

function money(value: number): string {
  return `¥${value.toFixed(2)}`
}

/**
 * Render natural-language controls and the latest deterministic run for one saved case.
 * @param props - active case id, drawing availability, translator, and refresh callback.
 * @returns the workflow panel.
 */
export function CadWorkflowPanel({ caseId, hasDrawing, t, onApplied }: CadWorkflowPanelProps): ReactNode {
  const [instruction, setInstruction] = useState(t('workflow.defaultInstruction'))
  const [runs, setRuns] = useState<CadWorkflowRun[]>([])
  const [phase, setPhase] = useState<'loading' | 'idle' | 'running'>('loading')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setPhase('loading')
    setError(null)
    void listCadWorkflowRuns(caseId).then((loaded) => {
      if (cancelled) return
      setRuns(loaded)
      setPhase('idle')
    }).catch(() => {
      if (cancelled) return
      setError(t('workflow.loadFailed'))
      setPhase('idle')
    })
    return () => { cancelled = true }
  }, [caseId, t])

  const run = async (): Promise<void> => {
    if (!hasDrawing || phase === 'running') return
    setPhase('running')
    setError(null)
    try {
      const result = await runCadWorkflow(caseId, instruction)
      setRuns(previous => [result.run, ...previous.filter(item => item.id !== result.run.id)])
      onApplied(result.detail)
      setPhase('idle')
    } catch (failure) {
      setError(failure instanceof CadQuotationApiError && failure.code === 'invalid-workflow-options'
        ? t('workflow.invalidOptions')
        : t('workflow.runFailed'))
      setPhase('idle')
    }
  }

  const latest = runs[0] ?? null
  const busy = phase === 'running'
  const annotationHref = latest !== null && latest.annotation.available
    ? new URL(cadWorkflowAnnotationPath(latest.id), document.baseURI).href
    : null
  return (
    <section className={css.workflowPanel} aria-label={t('workflow.title')} data-workflow-panel="true">
      <div className={css.workflowHead}>
        <div>
          <h3 className={css.sectionTitle}>{t('workflow.title')}</h3>
          <p className={css.meta}>{t('workflow.description')}</p>
        </div>
        <span className={css.badge}>{t('workflow.version')}</span>
      </div>
      <form className={css.workflowForm} onSubmit={(event) => { event.preventDefault(); void run() }}>
        <label className={css.field}>
          <span>{t('workflow.instruction')}</span>
          <textarea rows={2} value={instruction} disabled={busy || !hasDrawing}
            onChange={(event) => { setInstruction(event.target.value) }} />
        </label>
        <div className={css.workflowActions}>
          <button type="submit" className={css.actionButtonPrimary} disabled={busy || !hasDrawing}>
            {busy ? t('workflow.running') : t('workflow.run')}
          </button>
          <span className={css.meta}>{hasDrawing ? t('workflow.hint') : t('workflow.needsDrawing')}</span>
        </div>
      </form>
      {error !== null && <p className={css.fieldError} role="alert">{error}</p>}
      {phase === 'loading' && <p className={css.meta} role="status">{t('workflow.loading')}</p>}
      {phase !== 'loading' && latest === null && <p className={css.meta}>{t('workflow.noRuns')}</p>}
      {latest !== null && (
        <div className={css.workflowResult}>
          <div className={css.workflowStatusRow}>
            <span className={clsx(css.badge, latest.status === 'succeeded' ? css.statusConfirmed : css.statusPending)}>
              {t(`workflow.status.${latest.status}`)}
            </span>
            <span className={css.meta}>
              {t('workflow.optionSummary', {
                confirm: t(latest.options.autoConfirm ? 'workflow.yes' : 'workflow.no'),
                annotate: t(latest.options.annotate ? 'workflow.yes' : 'workflow.no'),
                tax: latest.options.taxRatePct, discount: latest.options.discountPct,
                installation: latest.options.installationPerDoor,
              })}
            </span>
          </div>
          <p className={css.meta}>{t('workflow.demoPriceBook', { id: latest.priceBookId, version: latest.priceBookVersion })}</p>
          {latest.lines.length > 0 && (
            <div className={css.tableWrap}>
              <table className={css.table}>
                <caption className={css.srOnly}>{t('workflow.lines')}</caption>
                <thead><tr>
                  <th>{t('workflow.col.model')}</th>
                  <th>{t('workflow.col.class')}</th>
                  <th>{t('workflow.col.qty')}</th>
                  <th className={css.numberCell}>{t('workflow.col.price')}</th>
                  <th className={css.numberCell}>{t('workflow.col.amount')}</th>
                </tr></thead>
                <tbody>
                  {latest.lines.map(line => (
                    <tr key={line.doorId}>
                      <td>{line.model}<span className={css.meta}> · {line.widthMm} × {line.heightMm}</span></td>
                      <td>{t(`workflow.class.${line.classification}`)}</td>
                      <td>{line.quantity}</td>
                      <td className={css.numberCell}>{money(line.unitPrice)}</td>
                      <td className={css.numberCell}>{money(line.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className={css.workflowTotal}>{t('workflow.total', { total: money(latest.totals.total) })}</p>
          {latest.issues.length > 0 && (
            <div>
              <h4 className={css.workflowSubhead}>{t('workflow.issues')}</h4>
              <ul className={css.workflowIssues}>
                {latest.issues.map((issue, index) => (
                  <li key={`${issue.code}:${issue.doorId ?? index}:${index}`}>
                    {t(`workflow.issue.${issue.code}`)} <span className={css.meta}>{issue.detail}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div>
            <h4 className={css.workflowSubhead}>{t('workflow.steps')}</h4>
            <ol className={css.workflowSteps}>
              {latest.steps.map(step => (
                <li key={step.id} className={css.workflowStep} title={step.outputDigest}>
                  <span>{t(`workflow.step.${step.id}`)}</span>
                  <code>{digestText(step.outputDigest)}</code>
                </li>
              ))}
            </ol>
          </div>
          <p className={css.workflowDigest}>
            <span>{t('workflow.inputDigest', { digest: digestText(latest.inputDigest) })}</span>
            <span>{t('workflow.outputDigest', { digest: digestText(latest.outputDigest) })}</span>
          </p>
          {annotationHref !== null && (
            <a className={css.workflowDownload} href={annotationHref} download={latest.annotation.fileName ?? undefined}>
              {t('workflow.download')}
            </a>
          )}
          {latest.options.annotate && !latest.annotation.available && <p className={css.warn}>{t('workflow.annotationUnavailable')}</p>}
        </div>
      )}
    </section>
  )
}
