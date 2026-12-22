/** Source material intake, invoice review, and manual transcription for the travel audit workbench. */
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { fileSizeText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  amountText, type TravelCaseDetail, type TravelFileKind, type TravelInvoiceCategory, type TravelInvoiceRecord,
} from '../../domain.ts'
import { openTravelWorkspaceFile, travelFileRawPath } from '../travel-api.ts'
import type { TravelLocaleKey } from '../locales.ts'
import css from './TravelWorkbenchPage.module.css'

const categories: readonly TravelInvoiceCategory[] = ['accommodation', 'toll', 'transport', 'other', 'parking']
const fileKinds: readonly TravelFileKind[] = ['claim', 'invoice', 'toll-summary', 'payment', 'approval', 'other', 'unclassified']
const categoryKey: Record<TravelInvoiceCategory, TravelLocaleKey> = {
  accommodation: 'invoices.category.accommodation', toll: 'invoices.category.toll',
  transport: 'invoices.category.transport', parking: 'invoices.category.parking', other: 'invoices.category.other',
}

function fileHref(caseId: string, fileId: string): string {
  return new URL(travelFileRawPath(caseId, fileId), document.baseURI).href
}

function openMaterial(event: MouseEvent<HTMLAnchorElement>, caseId: string, fileId: string): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  void openTravelWorkspaceFile(caseId, fileId).catch(() => {
    window.open(fileHref(caseId, fileId), '_blank', 'noopener,noreferrer')
  })
}

function invoiceSummary(invoices: readonly TravelInvoiceRecord[]): { count: number; total: number } {
  const seen = new Set<string>()
  let count = 0
  let total = 0
  for (const invoice of invoices) {
    if (invoice.total === null) continue
    const key = invoice.invoiceNo?.trim() || `record:${invoice.id}`
    if (seen.has(key)) continue
    seen.add(key)
    count += 1
    total += invoice.total
  }
  return { count, total }
}

/** Props of the materials card. */
export interface MaterialsPanelProps {
  readonly detail: TravelCaseDetail
  readonly busy: boolean
  readonly progress: string | null
  readonly t: PropsLocale<'travelAudit'>['t']
  readonly onUploadFiles: (files: File[]) => Promise<void>
  readonly onImportDirectory: (path: string) => Promise<void>
  readonly onAddInvoice: (input: {
    fileId: string
    category: TravelInvoiceCategory
    total: number
    invoiceNo?: string
    invoiceDate?: string
  }) => Promise<void>
}

/**
 * Render file intake, extracted invoice rows, and a manual invoice entry form for scans.
 * @param props - active case, busy/progress state, translator, and intake actions.
 * @returns the materials section.
 */
export function MaterialsPanel({
  detail, busy, progress, t, onUploadFiles, onImportDirectory, onAddInvoice,
}: MaterialsPanelProps): ReactNode {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const [folderPath, setFolderPath] = useState('')
  const [sourceId, setSourceId] = useState('')
  const [category, setCategory] = useState<TravelInvoiceCategory>('accommodation')
  const [total, setTotal] = useState('')
  const [invoiceNo, setInvoiceNo] = useState('')
  const [invoiceDate, setInvoiceDate] = useState('')
  const [localError, setLocalError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    folderInputRef.current?.setAttribute('webkitdirectory', '')
  }, [])

  const invoices = detail.case.invoices
  const summary = useMemo(() => invoiceSummary(invoices), [invoices])
  const fileCounts = useMemo(() => fileKinds.map(kind => ({
    kind, count: detail.case.files.filter(file => file.kind === kind).length,
  })).filter(item => item.count > 0), [detail.case.files])
  const candidates = useMemo(
    () => detail.case.files.filter(file => /\.(?:pdf|jpe?g|png|webp)$/iu.test(file.name)),
    [detail.case.files],
  )
  const candidateIds = candidates.map(file => file.id).join('|')
  useEffect(() => {
    if (!candidates.some(file => file.id === sourceId)) setSourceId(candidates[0]?.id ?? '')
  }, [candidateIds, sourceId, candidates])

  const handleFiles = (files: File[]): void => {
    if (files.length === 0) return
    void onUploadFiles(files).catch(() => {
      // The page shows the host error above the workbench and keeps the latest successful state.
    })
  }

  const submitManual = async (): Promise<void> => {
    const parsed = Number(total.trim().replace(/[,\s，]/gu, ''))
    if (sourceId === '' || total.trim() === '' || !Number.isFinite(parsed) || parsed <= 0) {
      setLocalError(t('invoices.manual.invalid'))
      return
    }
    setSubmitting(true)
    setLocalError(null)
    try {
      await onAddInvoice({
        fileId: sourceId, category, total: parsed,
        ...(invoiceNo.trim() === '' ? {} : { invoiceNo: invoiceNo.trim() }),
        ...(invoiceDate === '' ? {} : { invoiceDate }),
      })
      setTotal(''); setInvoiceNo(''); setInvoiceDate('')
    } catch {
      // The page renders the host validation or transport error.
    } finally {
      setSubmitting(false)
    }
  }

  const caseId = detail.case.id
  const disabled = busy || submitting

  return (
    <section className={css.card} aria-label={t('materials.title')}>
      <div className={css.cardHead}>
        <div>
          <h2 className={css.sectionTitle}>{t('materials.title')}</h2>
          <p className={css.meta}>{t('materials.description')}</p>
        </div>
      </div>
      <input ref={fileInputRef} className={css.fileInput} type="file" multiple
        accept=".xlsx,.pdf,.jpg,.jpeg,.png,.webp" aria-label={t('materials.uploadFiles')} disabled={disabled}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          handleFiles(files)
        }} />
      <input ref={folderInputRef} className={css.fileInput} type="file" multiple
        aria-label={t('materials.uploadFolder')} disabled={disabled}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          handleFiles(files)
        }} />
      <div className={css.actionRow}>
        <button type="button" className={css.actionButtonPrimary} disabled={disabled}
          onClick={() => { fileInputRef.current?.click() }}>
          {t('materials.uploadFiles')}
        </button>
        <button type="button" className={css.actionButton} disabled={disabled}
          onClick={() => { folderInputRef.current?.click() }}>
          {t('materials.uploadFolder')}
        </button>
      </div>
      <form className={css.pathForm} onSubmit={(event) => {
        event.preventDefault()
        if (folderPath.trim() === '') return
        void onImportDirectory(folderPath.trim()).catch(() => undefined)
      }}>
        <label className={css.field}><span>{t('materials.localPathLabel')}</span>
          <input value={folderPath} placeholder={t('materials.localPathPlaceholder')} disabled={disabled}
            onChange={(event) => { setFolderPath(event.target.value) }} />
        </label>
        <button type="submit" className={css.actionButton} disabled={disabled || folderPath.trim() === ''}>
          {t('materials.importPath')}
        </button>
      </form>
      {progress !== null && <p className={css.statusText} role="status">{progress}</p>}

      <h3 className={css.subTitle}>{t('materials.filesTitle', { count: detail.case.files.length })}</h3>
      {fileCounts.length > 0 && (
        <div className={css.chipRow}>
          {fileCounts.map(item => (
            <span key={item.kind} className={css.metaChip}>{t(`materials.kind.${item.kind}`)} {item.count}</span>
          ))}
        </div>
      )}
      {detail.case.files.length === 0 ? <p className={css.note}>{t('materials.noFiles')}</p> : (
        <div className={`${css.tableWrap} ${css.tableScroll}`} tabIndex={0} aria-label={t('materials.filesTitle', { count: detail.case.files.length })}>
          <table className={css.table}>
            <caption className={css.srOnly}>{t('materials.filesTitle', { count: detail.case.files.length })}</caption>
            <thead><tr>
              <th>{t('materials.col.name')}</th>
              <th>{t('materials.col.kind')}</th>
              <th>{t('materials.col.size')}</th>
              <th>{t('materials.col.actions')}</th>
            </tr></thead>
            <tbody>
              {detail.case.files.map(file => (
                <tr key={file.id}>
                  <td>
                    <span className={css.fileNameCell}>{file.name}</span>
                    {file.relativePath !== file.name && <div className={css.meta}>{file.relativePath}</div>}
                  </td>
                  <td><span className={css.kindTag}>{t(`materials.kind.${file.kind}`)}</span></td>
                  <td className={css.nowrap}>{fileSizeText(file.size)}</td>
                  <td>
                    <a className={css.textLink} href={fileHref(caseId, file.id)} target="_blank" rel="noreferrer"
                      onClick={(event) => { openMaterial(event, caseId, file.id) }}>
                      {t('materials.open')}
                    </a>
                    {file.kind === 'toll-summary' && typeof file.summaryTotal === 'number' && (
                      <div className={css.meta}>{t('materials.summaryTotal', { amount: amountText(file.summaryTotal) })}</div>
                    )}
                    {file.warnings?.map(warning => (
                      <div key={warning} className={css.warnText}>{t(`warnings.${warning}`)}</div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className={css.subSection}>
        <h3 className={css.subTitle}>{t('invoices.title')}</h3>
        <p className={css.meta}>{t('invoices.description')}</p>
        {invoices.length === 0 ? <p className={css.note}>{t('invoices.noInvoices')}</p> : (
          <>
            <p className={css.meta}>{t('invoices.summaryCount', { unique: summary.count, total: amountText(summary.total) })}</p>
            <div className={`${css.tableWrap} ${css.tableScroll}`} tabIndex={0} aria-label={t('invoices.title')}>
              <table className={`${css.table} ${css.invoiceTable}`}>
                <caption className={css.srOnly}>{t('invoices.title')}</caption>
                <thead><tr>
                  <th>{t('invoices.col.file')}</th>
                  <th>{t('invoices.col.page')}</th>
                  <th>{t('invoices.col.invoiceNo')}</th>
                  <th>{t('invoices.col.date')}</th>
                  <th>{t('invoices.col.category')}</th>
                  <th className={css.numberCell}>{t('invoices.col.total')}</th>
                  <th>{t('invoices.col.source')}</th>
                </tr></thead>
                <tbody>
                  {invoices.map(invoice => (
                    <tr key={invoice.id}>
                      <td><a className={css.textLink} href={fileHref(caseId, invoice.fileId)} target="_blank" rel="noreferrer"
                        onClick={(event) => { openMaterial(event, caseId, invoice.fileId) }}>{invoice.fileName}</a></td>
                      <td>{invoice.page === null ? t('invoices.missingValue') : invoice.page}</td>
                      <td className={css.mono}>{invoice.invoiceNo ?? t('invoices.missingValue')}</td>
                      <td className={css.nowrap}>{invoice.invoiceDate ?? t('invoices.missingValue')}</td>
                      <td>{t(categoryKey[invoice.category])}</td>
                      <td className={`${css.numberCell} ${css.nowrap}`}>{amountText(invoice.total)}</td>
                      <td>{t(`invoices.source.${invoice.source}`)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      <div className={css.subSection}>
        <h3 className={css.subTitle}>{t('invoices.manual.title')}</h3>
        <p className={css.meta}>{t('invoices.manual.description')}</p>
        {candidates.length === 0 ? <p className={css.note}>{t('invoices.manual.noFiles')}</p> : (
          <div className={css.manualGrid}>
            <label className={css.field}><span>{t('invoices.manual.file')}</span>
              <select value={sourceId} disabled={disabled} aria-label={t('invoices.manual.file')}
                onChange={(event) => { setSourceId(event.target.value) }}>
                {candidates.map(file => (
                  <option key={file.id} value={file.id}>{file.relativePath || file.name}</option>
                ))}
              </select>
            </label>
            <label className={css.field}><span>{t('invoices.manual.category')}</span>
              <select value={category} disabled={disabled} aria-label={t('invoices.manual.category')}
                onChange={(event) => { setCategory(event.target.value as TravelInvoiceCategory) }}>
                {categories.map(item => <option key={item} value={item}>{t(categoryKey[item])}</option>)}
              </select>
            </label>
            <label className={css.field}><span>{t('invoices.manual.total')}</span>
              <input inputMode="decimal" value={total} placeholder="0.00" disabled={disabled}
                onChange={(event) => { setTotal(event.target.value) }} />
            </label>
            <label className={css.field}><span>{t('invoices.manual.number')}</span>
              <input value={invoiceNo} disabled={disabled} onChange={(event) => { setInvoiceNo(event.target.value) }} />
            </label>
            <label className={css.field}><span>{t('invoices.manual.date')}</span>
              <input type="date" value={invoiceDate} disabled={disabled}
                onChange={(event) => { setInvoiceDate(event.target.value) }} />
            </label>
            <div className={css.manualAction}>
              <button type="button" className={css.actionButton} disabled={disabled}
                onClick={() => { void submitManual() }}>
                {submitting ? t('invoices.manual.adding') : t('invoices.manual.add')}
              </button>
            </div>
          </div>
        )}
        {localError !== null && <p className={css.fieldError} role="alert">{localError}</p>}
      </div>
    </section>
  )
}
