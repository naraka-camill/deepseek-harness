/** Full-page travel expense audit workbench: persistent cases, evidence intake, deterministic runs, and history. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  IconLoadingOutlineRegular, IconSparkleRegular, IconWarningOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import {
  type TravelAuditRun, type TravelCaseDetail, type TravelCaseSummary, type TravelConclusion,
  type TravelInvoiceCategory, type TravelManualFacts, type TravelStandardSnapshot,
} from '../../domain.ts'
import {
  TRAVEL_AUDIT_FILE_EXTENSIONS, TRAVEL_AUDIT_MAX_FILE_BYTES, type TravelDingTalkImportView, type TravelWorkspaceStatusView,
} from '../../shared.ts'
import {
  TravelAuditApiError, addTravelInvoice, createTravelCase, deleteTravelCase, getTravelCase, getTravelStandard,
  importTravelDirectory, listTravelCases, listTravelRuns, patchTravelCase, runTravelAudit, uploadTravelFile,
  uploadTravelStandard, getTravelWorkspaceStatus, setTravelWorkspaceDirectory, openTravelWorkspaceSummary,
  travelWorkspaceSummaryUrl,
} from '../travel-api.ts'
import type { TravelLocaleKey } from '../locales.ts'
import { AuditPanel, type FindingFilter } from './AuditPanel.tsx'
import { FactsForm } from './FactsForm.tsx'
import { ConnectorsPanel } from './ConnectorsPanel.tsx'
import { MaterialsPanel } from './MaterialsPanel.tsx'
import { QueuePanel } from './QueuePanel.tsx'
import { OverviewPanel, type WorkbenchTab } from './OverviewPanel.tsx'
import { TravelGlyph } from '../TravelPanelIcon.tsx'
import css from './TravelWorkbenchPage.module.css'

/** Props of the root-scoped travel expense audit workbench. */
export type TravelWorkbenchPageProps = PropsRuntime<'main'> & PropsLocale<'travelAudit'> & {
  /** Native workspace directory chooser injected by the plugin entry. */
  readonly pickDirectory?: () => Promise<string | null>
}

type Translator = TravelWorkbenchPageProps['t']
type Phase = 'boot' | 'idle' | 'loading' | 'creating' | 'uploading' | 'saving' | 'auditing' | 'deleting'

const conclusionKey: Record<TravelConclusion, TravelLocaleKey> = {
  passed: 'audit.conclusion.passed', failed: 'audit.conclusion.failed', 'needs-review': 'audit.conclusion.needs-review',
}

const conclusionClass: Record<TravelConclusion, string | undefined> = {
  passed: css.conclusionPassed, failed: css.conclusionFailed, 'needs-review': css.conclusionReview,
}

const primaryViewOrder: readonly WorkbenchTab[] = ['overview', 'materials', 'audit']
const secondaryViewOrder: readonly WorkbenchTab[] = ['facts', 'connectors']

const allowedExtensions = new Set<string>(TRAVEL_AUDIT_FILE_EXTENSIONS)

function extensionOf(name: string): string {
  const match = /\.[^.]+$/u.exec(name)
  return match?.[0]?.toLowerCase() ?? ''
}

function relativePathOf(file: File): string {
  const relative = file.webkitRelativePath.trim()
  return relative === '' ? file.name : relative
}

function failureText(error: unknown, t: Translator): string {
  const code = error instanceof TravelAuditApiError ? error.code : ''
  if (code === 'too-large' || code === 'file-too-large' || code === 'directory-too-large') return t('error.fileTooLarge')
  if (code === 'unsupported-file') return t('error.unsupported')
  if (code === 'standard-unreadable' || code === 'invalid-workbook') return t('error.standardUnreadable')
  if (code === 'directory-unreadable') return t('error.directoryUnreadable')
  if (code === 'workspace-not-configured' || code === 'invalid-workspace-directory' || code === 'workspace-not-writable') return t('workspace.selectFailed')
  if (code === 'empty-file' || code === 'invalid-file') return t('error.invalidFile')
  if (code.startsWith('invalid-')) return t('error.invalidInput')
  return t('error.requestFailed')
}

function mergeSummary(
  list: readonly TravelCaseSummary[], detail: TravelCaseDetail, lastRun: TravelAuditRun | null | undefined,
): TravelCaseSummary[] {
  const existing = list.find(item => item.id === detail.case.id)
  const summary: TravelCaseSummary = {
    id: detail.case.id, name: detail.case.name, applicant: detail.facts.applicant,
    updatedAt: detail.case.updatedAt, fileCount: detail.case.files.length, invoiceCount: detail.case.invoices.length,
    claimedTotal: detail.facts.claimedTotal,
    conclusion: lastRun === undefined ? existing?.conclusion ?? null : lastRun?.conclusion ?? null,
    lastAuditedAt: lastRun === undefined ? existing?.lastAuditedAt ?? null : lastRun?.createdAt ?? null,
  }
  return [summary, ...list.filter(item => item.id !== summary.id)]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
}

/** @param props - framework-injected translation and runtime props. @returns the full travel audit workbench. */
export function TravelWorkbenchPage({ t, pickDirectory }: TravelWorkbenchPageProps): ReactNode {
  const [cases, setCases] = useState<TravelCaseSummary[]>([])
  const [detail, setDetail] = useState<TravelCaseDetail | null>(null)
  const [standard, setStandard] = useState<TravelStandardSnapshot | null>(null)
  const [runs, setRuns] = useState<TravelAuditRun[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [filter, setFilter] = useState<FindingFilter>('all')
  const [tab, setTab] = useState<WorkbenchTab>('overview')
  const [moreTabsOpen, setMoreTabsOpen] = useState(false)
  const [workspace, setWorkspace] = useState<TravelWorkspaceStatusView | null>(null)
  const [workspaceBusy, setWorkspaceBusy] = useState(false)
  const [workspaceError, setWorkspaceError] = useState<string | null>(null)
  const [view, setView] = useState<'queue' | 'case'>('queue')
  const [phase, setPhase] = useState<Phase>('boot')
  const [failure, setFailure] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [uploadText, setUploadText] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [standardBusy, setStandardBusy] = useState(false)
  const requestSeq = useRef(0)
  const mounted = useRef(true)
  const standardInputRef = useRef<HTMLInputElement>(null)
  const isMounted = (): boolean => mounted.current

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; requestSeq.current++ }
  }, [])

  const loadWorkspace = useCallback(async (): Promise<void> => {
    try {
      const loaded = await getTravelWorkspaceStatus()
      if (mounted.current) { setWorkspace(loaded); setWorkspaceError(null) }
    } catch (error) {
      if (mounted.current) setWorkspaceError(failureText(error, t))
    }
  }, [t])

  useEffect(() => { void loadWorkspace() }, [loadWorkspace])

  useEffect(() => {
    if (tab === 'facts' || tab === 'connectors') setMoreTabsOpen(true)
  }, [tab])

  const chooseWorkspace = async (): Promise<void> => {
    if (workspaceBusy || pickDirectory === undefined) return
    setWorkspaceBusy(true)
    setWorkspaceError(null)
    try {
      const directory = await pickDirectory()
      if (directory === null) return
      const next = await setTravelWorkspaceDirectory(directory)
      if (mounted.current) setWorkspace(next)
    } catch (error) {
      if (mounted.current) setWorkspaceError(failureText(error, t))
    } finally {
      if (mounted.current) setWorkspaceBusy(false)
    }
  }

  const adopt = useCallback((next: TravelCaseDetail, lastRun: TravelAuditRun | null | undefined): void => {
    setDetail(next)
    setCases(previous => mergeSummary(previous, next, lastRun))
  }, [])

  useEffect(() => {
    const status = { cancelled: false }
    const isCancelled = (): boolean => status.cancelled
    setPhase('boot')
    void (async () => {
      try {
        const [loadedCases, loadedStandard] = await Promise.all([listTravelCases(), getTravelStandard()])
        if (isCancelled()) return
        setCases(loadedCases)
        setStandard(loadedStandard)
        const first = loadedCases[0]
        if (first !== undefined) {
          const [loadedDetail, loadedRuns] = await Promise.all([getTravelCase(first.id), listTravelRuns(first.id)])
          if (isCancelled()) return
          setDetail(loadedDetail)
          setRuns(loadedRuns)
          setSelectedRunId(loadedRuns[0]?.id ?? null)
          setTab('overview')
          setMoreTabsOpen(false)
          setCases(previous => mergeSummary(previous, loadedDetail, loadedRuns[0] ?? null))
        }
      } catch (error) {
        if (!isCancelled()) setFailure(failureText(error, t))
      } finally {
        if (!isCancelled()) setPhase('idle')
      }
    })()
    return () => { status.cancelled = true }
  }, [t])

  const busy = phase !== 'idle' && phase !== 'boot'
  const auditing = phase === 'auditing'

  const openCase = useCallback(async (id: string): Promise<void> => {
    const current = ++requestSeq.current
    setPhase('loading')
    setFailure(null)
    setNotice(null)
    setConfirmDelete(false)
    try {
      const [loadedDetail, loadedRuns] = await Promise.all([getTravelCase(id), listTravelRuns(id)])
      if (!mounted.current || current !== requestSeq.current) return
      setDetail(loadedDetail)
      setCases(previous => mergeSummary(previous, loadedDetail, loadedRuns[0] ?? null))
      setRuns(loadedRuns)
      setSelectedRunId(loadedRuns[0]?.id ?? null)
      setFilter('all')
      setTab('overview')
      setMoreTabsOpen(false)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }, [t])

  const createCase = async (): Promise<void> => {
    const current = ++requestSeq.current
    setPhase('creating')
    setFailure(null)
    setNotice(null)
    try {
      const created = await createTravelCase({ name: t('workbench.newCaseName', { n: cases.length + 1 }) })
      if (!mounted.current || current !== requestSeq.current) return
      adopt(created, null)
      setRuns([])
      setSelectedRunId(null)
      setFilter('all')
      setTab('overview')
      setMoreTabsOpen(false)
      setView('case')
      setConfirmDelete(false)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const renameCase = async (name: string): Promise<void> => {
    if (detail === null) return
    const current = ++requestSeq.current
    setPhase('saving')
    setFailure(null)
    try {
      const next = await patchTravelCase(detail.case.id, { name })
      if (mounted.current && current === requestSeq.current) adopt(next, undefined)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const saveFacts = useCallback(async (manual: TravelManualFacts): Promise<void> => {
    if (detail === null) return
    const id = detail.case.id
    setPhase('saving')
    setFailure(null)
    setNotice(null)
    try {
      const next = await patchTravelCase(id, { manual })
      if (!mounted.current) return
      setDetail(next)
      setCases(previous => mergeSummary(previous, next, undefined))
      setNotice(t('facts.saved'))
    } catch (error) {
      if (mounted.current) setFailure(failureText(error, t))
      throw error
    } finally {
      if (mounted.current) setPhase('idle')
    }
  }, [detail, t])

  const resetFacts = useCallback(async (): Promise<void> => {
    if (detail === null) return
    setPhase('saving')
    setFailure(null)
    setNotice(null)
    try {
      const next = await patchTravelCase(detail.case.id, { manual: null })
      if (!mounted.current) return
      setDetail(next)
      setCases(previous => mergeSummary(previous, next, undefined))
      setNotice(t('facts.resetDone'))
    } catch (error) {
      if (mounted.current) setFailure(failureText(error, t))
      throw error
    } finally {
      if (mounted.current) setPhase('idle')
    }
  }, [detail, t])

  const uploadFiles = useCallback(async (files: File[]): Promise<void> => {
    if (detail === null) return
    const id = detail.case.id
    const accepted = files.filter(file => allowedExtensions.has(extensionOf(file.name))
      && file.size > 0 && file.size <= TRAVEL_AUDIT_MAX_FILE_BYTES)
    const skipped = files.length - accepted.length
    if (accepted.length === 0) { setFailure(t('error.unsupported')); return }
    setPhase('uploading')
    setFailure(null)
    setNotice(null)
    let added = 0
    let duplicated = 0
    let failed: unknown = null
    try {
      for (let index = 0; index < accepted.length; index++) {
        const file = accepted[index] as File
        setUploadText(t('materials.uploadingProgress', { done: index + 1, total: accepted.length, name: file.name }))
        try {
          const bytes = new Uint8Array(await file.arrayBuffer())
          const result = await uploadTravelFile(id, file.name, relativePathOf(file), bytes)
          if (result.added) added += 1
          else duplicated += 1
        } catch (error) {
          failed = error
          break
        }
      }
    } finally {
      setUploadText(null)
    }
    try {
      const next = await getTravelCase(id)
      if (mounted.current) {
        setDetail(next)
        setCases(previous => mergeSummary(previous, next, undefined))
      }
    } catch (error) {
      if (failed === null) failed = error
    }
    if (failed !== null) setFailure(failureText(failed, t))
    else setNotice(t('materials.importDone', { imported: added, skipped: duplicated + skipped }))
    setPhase('idle')
  }, [detail, t])

  const importDirectory = useCallback(async (path: string): Promise<void> => {
    if (detail === null) return
    const id = detail.case.id
    setPhase('uploading')
    setFailure(null)
    setNotice(null)
    setUploadText(t('materials.importing'))
    try {
      const result = await importTravelDirectory(id, path)
      if (!mounted.current) return
      setDetail(result.detail)
      setCases(previous => mergeSummary(previous, result.detail, undefined))
      const skippedNames = result.skippedNames.length > 0 ? ` ${t('materials.importSkipped', { names: result.skippedNames.join(', ') })}` : ''
      setNotice(t('materials.importDone', { imported: result.imported, skipped: result.skipped }) + skippedNames)
    } catch (error) {
      if (mounted.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current) { setUploadText(null); setPhase('idle') }
    }
  }, [detail, t])

  const addInvoice = useCallback(async (input: {
    fileId: string
    category: TravelInvoiceCategory
    total: number
    invoiceNo?: string
    invoiceDate?: string
  }): Promise<void> => {
    if (detail === null) return
    setPhase('saving')
    setFailure(null)
    setNotice(null)
    try {
      const next = await addTravelInvoice(detail.case.id, input)
      if (!mounted.current) return
      setDetail(next)
      setCases(previous => mergeSummary(previous, next, undefined))
    } catch (error) {
      if (mounted.current) setFailure(failureText(error, t))
      throw error
    } finally {
      if (mounted.current) setPhase('idle')
    }
  }, [detail, t])

  const runAudit = useCallback(async (): Promise<void> => {
    if (detail === null) return
    const id = detail.case.id
    setPhase('auditing')
    setFailure(null)
    setNotice(null)
    try {
      const result = await runTravelAudit(id)
      if (!mounted.current) return
      setDetail(result.detail)
      setCases(previous => mergeSummary(previous, result.detail, result.run))
      setRuns(previous => [result.run, ...previous.filter(run => run.id !== result.run.id)])
      setSelectedRunId(result.run.id)
      setFilter('all')
      setTab('overview')
      setMoreTabsOpen(false)
    } catch (error) {
      if (mounted.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current) setPhase('idle')
    }
  }, [detail, t])

  const handleRunAudit = useCallback((): void => { void runAudit() }, [runAudit])

  const uploadStandardFile = async (file: File): Promise<void> => {
    if (extensionOf(file.name) !== '.xlsx') { setFailure(t('error.standardUnreadable')); return }
    setStandardBusy(true)
    setFailure(null)
    setNotice(null)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const snapshot = await uploadTravelStandard(file.name, bytes)
      if (!mounted.current) return
      setStandard(snapshot)
      if (detail !== null) {
        const next = await getTravelCase(detail.case.id)
        if (isMounted()) {
          setDetail(next)
          setCases(previous => mergeSummary(previous, next, undefined))
        }
      }
    } catch (error) {
      if (mounted.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current) setStandardBusy(false)
    }
  }

  const removeCase = async (): Promise<void> => {
    if (detail === null) return
    if (!confirmDelete) { setConfirmDelete(true); return }
    const current = ++requestSeq.current
    setPhase('deleting')
    setFailure(null)
    setNotice(null)
    try {
      await deleteTravelCase(detail.case.id)
      if (!mounted.current || current !== requestSeq.current) return
      const remaining = cases.filter(item => item.id !== detail.case.id)
      setCases(remaining)
      setDetail(null)
      setRuns([])
      setSelectedRunId(null)
      setTab('overview')
      setMoreTabsOpen(false)
      if (remaining.length === 0) setView('queue')
      setConfirmDelete(false)
      setPhase('idle')
      if (remaining[0] !== undefined) void openCase(remaining[0].id)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const selectRun = useCallback((id: string): void => { setSelectedRunId(id); setFilter('all') }, [])
  const openTab = useCallback((next: Exclude<WorkbenchTab, 'overview'>): void => { setTab(next) }, [])
  const viewLatestResult = useCallback((): void => {
    setSelectedRunId(runs[0]?.id ?? null)
    setFilter('all')
    setTab('audit')
  }, [runs])
  const adoptImportedCase = useCallback((result: TravelDingTalkImportView): void => {
    const next = result.detail
    setDetail(next)
    setRuns([])
    setSelectedRunId(null)
    setFilter('all')
    setTab('overview')
    setMoreTabsOpen(false)
    setConfirmDelete(false)
    setFailure(null)
    setCases(previous => mergeSummary(previous, next, null))
    setNotice(result.warnings.length > 0
      ? t('connectors.importedWithIssues', { count: result.warnings.length })
      : t('connectors.importedNotice'))
  }, [t])
  const adoptCaseUpdate = useCallback((next: TravelCaseDetail): void => { setDetail(next) }, [])
  const showQueue = useCallback((): void => { setView('queue') }, [])
  const openCaseFromQueue = useCallback((id: string): void => {
    setView('case')
    void openCase(id)
  }, [openCase])
  const refreshCases = useCallback((): void => {
    void (async () => {
      try {
        const loaded = await listTravelCases()
        if (mounted.current) setCases(loaded)
      } catch (error) {
        if (mounted.current) setFailure(failureText(error, t))
      }
      await loadWorkspace()
    })()
  }, [t, loadWorkspace])

  return (
    <div className={css.page}>
      <div className={css.pageScroll}>
        <div className={css.pageContent}>
          <header className={css.heading}>
            <div className={css.eyebrow}><IconSparkleRegular size={12} /><span>{t('page.eyebrow')}</span></div>
            <h1>{t('page.title')}</h1>
            <p className={css.description}>{t('page.description')}</p>
          </header>
          {failure !== null && (
            <p className={css.failure} role="alert"><IconWarningOutlineRegular size={14} /><span>{failure}</span></p>
          )}
          {notice !== null && <p className={css.noticeBanner} role="status">{notice}</p>}
          <section className={css.workspaceBar} aria-label={t('workspace.title')}>
            <div className={css.workspaceMain}>
              <span className={css.workspaceTitle}>{t('workspace.title')}</span>
              {workspace?.directory ? (
                <>
                  <code className={css.workspacePath} title={workspace.directory}>{workspace.directory}</code>
                  {!workspace.exists && <span className={css.metaChipWarn}>{t('workspace.missing')}</span>}
                </>
              ) : <span className={css.workspaceHint}>{t('workspace.notSelected')}</span>}
              <span className={css.workspaceHint}>{t('workspace.attachmentsHint')}</span>
              {workspaceError !== null && <span className={css.connectorError} role="alert">{workspaceError}</span>}
            </div>
            <div className={css.workspaceActions}>
              {workspace?.summaryPath ? (
                <a className={css.textLink} href={travelWorkspaceSummaryUrl()} target="_blank" rel="noreferrer"
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                    event.preventDefault()
                    void openTravelWorkspaceSummary().catch(() => {
                      window.open(travelWorkspaceSummaryUrl(), '_blank', 'noopener,noreferrer')
                    })
                  }}>
                  {t('workspace.openSummary')}
                </a>
              ) : null}
              <button type="button" className={css.actionButton}
                onClick={() => { void chooseWorkspace() }} disabled={workspaceBusy || pickDirectory === undefined}>
                {workspaceBusy ? t('workspace.choosing') : workspace?.directory ? t('workspace.change') : t('workspace.choose')}
              </button>
            </div>
          </section>
          {phase === 'boot' ? (
            <p className={css.loading} role="status"><IconLoadingOutlineRegular className={css.spinner} size={16} />{t('common.loading')}</p>
          ) : (
            <div className={css.shell}>
              <main className={css.workArea}>
                <section className={css.pageToolbar} aria-label={t('queue.title')}>
                  {view === 'case' && detail !== null ? (
                    <button type="button" className={css.actionButton} onClick={showQueue}>
                      {t('queue.back')}
                    </button>
                  ) : (
                    <button type="button" className={css.actionButton} onClick={() => { void createCase() }} disabled={busy}>
                      {t('workbench.newCase')}
                    </button>
                  )}
                  <details className={css.standardMenu}>
                    <summary className={css.standardSummary}>
                      <span className={css.standardSummaryLabel}>{t('standard.title')}</span>
                      <span className={css.standardSummaryValue}>
                        {standard === null ? t('standard.none') : t('standard.current', { fileName: standard.fileName, count: standard.rows.length })}
                      </span>
                    </summary>
                    <div className={css.standardMenuBody}>
                      <p className={css.meta}>{t('standard.hint')}</p>
                      {standard !== null && <p className={css.meta}>{t('standard.digest', { digest: standard.digest.slice(0, 12) })}</p>}
                      <input ref={standardInputRef} className={css.fileInput} type="file" accept=".xlsx"
                        aria-label={t('standard.upload')} disabled={busy || standardBusy}
                        onChange={(event) => {
                          const file = event.currentTarget.files?.[0]
                          event.currentTarget.value = ''
                          if (file !== undefined) void uploadStandardFile(file)
                        }} />
                      <button type="button" className={css.actionButton} disabled={busy || standardBusy}
                        onClick={() => { standardInputRef.current?.click() }}>
                        {standardBusy ? t('standard.uploading') : standard === null ? t('standard.upload') : t('standard.replace')}
                      </button>
                    </div>
                  </details>
                </section>
                {view === 'queue' ? (
                  <QueuePanel t={t} cases={cases} onOpenCase={openCaseFromQueue} onRefreshCases={refreshCases} />
                ) : detail === null ? (
                  <section className={css.blank}>
                    <div className={css.blankArt} aria-hidden="true"><TravelGlyph size={28} /></div>
                    <h2 className={css.dropTitle}>{t('workbench.noCaseTitle')}</h2>
                    <p className={css.dropHint}>{t('workbench.noCaseHint')}</p>
                    <button type="button" className={css.actionButtonPrimary} onClick={() => { void createCase() }} disabled={busy}>
                      {t('workbench.newCase')}
                    </button>
                  </section>
                ) : (
                  <>
                    <section className={css.caseHeader} aria-label={t('workbench.caseHeader')}>
                      <div className={css.caseHeaderMain}>
                        <div className={css.caseTitleRow}>
                          <label className={css.titleField}><span>{t('workbench.caseName')}</span>
                            <input key={`${detail.case.id}:${detail.case.name}`} defaultValue={detail.case.name}
                              aria-label={t('workbench.caseName')} disabled={busy}
                              onBlur={(event) => {
                                const value = event.currentTarget.value.trim()
                                if (value !== '' && value !== detail.case.name) void renameCase(value)
                              }} />
                          </label>
                          {runs[0] !== undefined ? (
                            <span className={clsx(css.conclusionBadge, conclusionClass[runs[0].conclusion])}>
                              {t(conclusionKey[runs[0].conclusion])}
                            </span>
                          ) : <span className={css.statusMuted}>{t('workbench.notAudited')}</span>}
                        </div>
                        <div className={css.metaChipRow}>
                          <span className={css.metaChip}>{t('workbench.applicantChip', { name: detail.facts.applicant || '—' })}</span>
                          <span className={css.metaChip}>{t('workbench.periodChip', {
                            start: detail.facts.travelStart || '—', end: detail.facts.travelEnd || '—',
                          })}</span>
                          <span className={css.metaChip}>{t('workbench.fileChip', { count: detail.case.files.length })}</span>
                          <span className={css.metaChip}>{t('workbench.invoiceChip', { count: detail.case.invoices.length })}</span>
                          {detail.standardRow !== null ? (
                            <span className={css.metaChip}>{t('workbench.standardChip', { row: detail.standardRow.sourceRow })}</span>
                          ) : <span className={css.metaChipWarn}>{t('workbench.standardMissingChip')}</span>}
                          {Object.keys(detail.case.manual).length > 0 && (
                            <span className={css.metaChipWarn}>{t('workbench.manualChip')}</span>
                          )}
                        </div>
                      </div>
                      <div className={css.caseActions}>
                        <button type="button" className={css.actionButtonPrimary} disabled={busy} onClick={handleRunAudit}>
                          {auditing ? t('audit.running') : runs.length > 0 ? t('audit.rerun') : t('audit.run')}
                        </button>
                        <button type="button" className={clsx(css.actionButton, confirmDelete && css.dangerButton)}
                          onClick={() => { void removeCase() }} disabled={busy}>
                          {phase === 'deleting' ? t('workbench.deleting') : confirmDelete ? t('workbench.confirmDelete') : t('workbench.deleteCase')}
                        </button>
                      </div>
                    </section>
                    <nav className={css.tabBar} role="tablist" aria-label={t('workbench.tabsLabel')}>
                      {primaryViewOrder.map(item => (
                        <button key={item} type="button" role="tab" id={`travel-tab-${item}`}
                          aria-selected={tab === item} aria-controls={`travel-panel-${item}`}
                          className={clsx(css.tabButton, tab === item && css.tabButtonActive)}
                          onClick={() => { setTab(item) }}>
                          {t(`workbench.tab.${item}`)}
                        </button>
                      ))}
                      <details className={css.tabMore} open={moreTabsOpen}
                        onToggle={(event) => { setMoreTabsOpen(event.currentTarget.open) }}>
                        <summary className={css.tabMoreSummary}>{t('workbench.moreTabs')}</summary>
                        <div className={css.tabMoreList}>
                          {secondaryViewOrder.map(item => (
                            <button key={item} type="button" role="tab" id={`travel-tab-${item}`}
                              aria-selected={tab === item} aria-controls={`travel-panel-${item}`}
                              className={clsx(css.tabButton, tab === item && css.tabButtonActive)}
                              onClick={() => { setTab(item) }}>
                              {t(`workbench.tab.${item}`)}
                            </button>
                          ))}
                        </div>
                      </details>
                    </nav>
                    <div id={`travel-panel-${tab}`} role="tabpanel" aria-labelledby={`travel-tab-${tab}`} className={css.tabPanel}>
                      {tab === 'overview' && (
                        <OverviewPanel detail={detail} runs={runs} t={t} onOpenTab={openTab} onViewResult={viewLatestResult} />
                      )}
                      {tab === 'facts' && (
                        <FactsForm detail={detail} busy={busy} t={t} onSave={saveFacts} onReset={resetFacts} />
                      )}
                      {tab === 'materials' && (
                        <MaterialsPanel detail={detail} busy={busy} progress={uploadText} t={t}
                          onUploadFiles={uploadFiles} onImportDirectory={importDirectory} onAddInvoice={addInvoice} />
                      )}
                      {tab === 'audit' && (
                        <AuditPanel runs={runs} files={detail.case.files} selectedRunId={selectedRunId} filter={filter} t={t}
                          onSelectRun={selectRun} onFilterChange={setFilter} />
                      )}
                      {tab === 'connectors' && (
                        <ConnectorsPanel detail={detail} busy={busy} t={t} onImported={adoptImportedCase} onCaseUpdated={adoptCaseUpdate} />
                      )}
                    </div>
                  </>
                )}
              </main>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
