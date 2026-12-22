/** CAD door quotation workbench: persistent cases, drawing review, door confirmation, and quote totals. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { DragEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import clsx from 'clsx'
import {
  IconLayersOutlineRegular, IconLoadingOutlineRegular, IconSparkleRegular,
  IconWarningOutlineRegular, fileSizeText,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { CAD_MAX_FILE_BYTES } from '../../shared.ts'
import {
  addCadDoor, createCadCase, deleteCadCase, deleteCadDoor, getCadCase, listCadCases, patchCadCase,
  updateCadDoor, uploadCadDrawing, CadQuotationApiError,
} from './cad-api.ts'
import {
  summarizeCadCase,
  type CadCaseDetail, type CadCaseSummary, type CadDoorDraft, type CadDoorItem,
  type CadDoorStatus, type CadQuoteSettings, type CadQuoteSummary,
} from '../../domain.ts'
import type { CadParseErrorCode } from './types.ts'
import { SAMPLE_DXF } from './demo.ts'
import { CadGlyph } from './CadPanelIcon.tsx'
import { CadWorkflowPanel } from './CadWorkflowPanel.tsx'
import { CadCalloutOverlay } from './CadCalloutOverlay.tsx'
import { buildCadCalloutOccupancy, layoutCadCallouts } from '../../callout-layout.ts'
import type { CadLocaleKey } from '../locales.ts'
import css from './CadWorkbenchPage.module.css'

/** Props of the root-scoped CAD door quotation workbench. */
export type CadWorkbenchPageProps = PropsRuntime<'main'> & PropsLocale<'cadQuotation'>

type Translator = CadWorkbenchPageProps['t']
type Phase = 'boot' | 'idle' | 'loading' | 'creating' | 'uploading' | 'saving'

const MIN_ZOOM = 0.1
const MAX_ZOOM = 8
const RASTERIZE_DELAY_MS = 1000

const PARSE_ERROR_KEY: Readonly<Record<CadParseErrorCode, CadLocaleKey>> = {
  'empty-file': 'error.emptyFile',
  'dwg-unsupported': 'error.dwg',
  'binary-dxf-unsupported': 'error.binaryDxf',
  'not-dxf': 'error.notDxf',
  'invalid-dxf': 'error.invalidDxf',
}

function isParseErrorCode(code: string): code is CadParseErrorCode {
  return code in PARSE_ERROR_KEY
}

function failureText(error: unknown, t: Translator): string {
  const code = error instanceof CadQuotationApiError ? error.code : 'unknown'
  if (code === 'too-large') return t('error.tooLarge', { size: fileSizeText(CAD_MAX_FILE_BYTES) })
  if (code === 'unsupported-file') return t('error.unsupported')
  if (isParseErrorCode(code)) return t(PARSE_ERROR_KEY[code])
  if (code === 'dwg-unreadable') return t('error.dwg')
  return t('error.requestFailed')
}

function useSvgUrl(svg: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (svg === null) { setUrl(null); return }
    const next = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
    setUrl(next)
    return () => { URL.revokeObjectURL(next) }
  }, [svg])
  return url
}

interface CadMarkerCluster {
  readonly doorId: string
  readonly doorIndex: number
  readonly type: string
  readonly x: number
  readonly y: number
  readonly count: number
}

/**
 * Combine automatic anchor badges that would overlap at the current display scale.
 * @param doors - current door rows with normalized insertion anchors.
 * @param stageWidth - current displayed drawing width in pixels, when measured.
 * @param stageHeight - current displayed drawing height in pixels, when measured.
 * @returns one badge per visually distinct group of anchors.
 */
function clusterDoorAnchors(doors: readonly CadDoorItem[], stageWidth: number | null, stageHeight: number | null): CadMarkerCluster[] {
  const width = stageWidth ?? 480
  const height = stageHeight ?? 400
  const clusters: CadMarkerCluster[] = []
  for (const [doorIndex, door] of doors.entries()) {
    const groups: Array<{ x: number; y: number; count: number }> = []
    for (const anchor of door.anchors) {
      const match = groups.find(group => Math.hypot((anchor[0] - group.x) * width, (anchor[1] - group.y) * height) <= 24)
      if (match === undefined) { groups.push({ x: anchor[0], y: anchor[1], count: 1 }); continue }
      match.x = (match.x * match.count + anchor[0]) / (match.count + 1)
      match.y = (match.y * match.count + anchor[1]) / (match.count + 1)
      match.count += 1
    }
    for (const group of groups) clusters.push({ doorId: door.id, doorIndex, type: door.type, ...group })
  }
  return clusters
}

function moneyText(value: number): string {
  return `¥${value.toFixed(2)}`
}

function parseOptionalNumber(text: string): number | null | 'invalid' {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : 'invalid'
}

function DoorEditor({
  door, t, busy, onSave, onDelete,
}: {
  door: CadDoorItem
  t: Translator
  busy: boolean
  onSave: (draft: CadDoorDraft) => void
  onDelete: () => void
}): ReactNode {
  const [type, setType] = useState(door.type)
  const [width, setWidth] = useState(door.widthMm === null ? '' : String(door.widthMm))
  const [height, setHeight] = useState(door.heightMm === null ? '' : String(door.heightMm))
  const [quantity, setQuantity] = useState(String(door.quantity))
  const [unitPrice, setUnitPrice] = useState(door.unitPrice === null ? '' : String(door.unitPrice))
  const [note, setNote] = useState(door.note)
  const [localError, setLocalError] = useState<string | null>(null)

  const submit = (status: CadDoorStatus = door.status): void => {
    const widthMm = parseOptionalNumber(width)
    const heightMm = parseOptionalNumber(height)
    const price = parseOptionalNumber(unitPrice)
    const quantityValue = Number(quantity)
    if (type.trim() === '' || widthMm === 'invalid' || heightMm === 'invalid' || price === 'invalid'
      || !Number.isInteger(quantityValue) || quantityValue < 1) {
      setLocalError(t('workbench.invalidFields'))
      return
    }
    setLocalError(null)
    onSave({ type: type.trim(), widthMm, heightMm, quantity: quantityValue, unitPrice: price, note: note.trim(), status })
  }

  return (
    <section className={css.editor} aria-label={t('workbench.editorTitle')}>
      <div className={css.editorHead}>
        <h3 className={css.sectionTitle}>{t('workbench.editorTitle')}</h3>
        <span className={clsx(css.badge, statusClass[door.status])}>{t(`workbench.status.${door.status}`)}</span>
      </div>
      <label className={css.field}><span>{t('workbench.type')}</span>
        <input value={type} onChange={(event) => { setType(event.target.value) }} disabled={busy} />
      </label>
      <div className={css.fieldGroup}>
        <label className={css.field}><span>{t('workbench.width')}</span>
          <input type="number" min="0" value={width} onChange={(event) => { setWidth(event.target.value) }} disabled={busy} />
        </label>
        <label className={css.field}><span>{t('workbench.height')}</span>
          <input type="number" min="0" value={height} onChange={(event) => { setHeight(event.target.value) }} disabled={busy} />
        </label>
        <label className={css.field}><span>{t('workbench.quantity')}</span>
          <input type="number" min="1" value={quantity} onChange={(event) => { setQuantity(event.target.value) }} disabled={busy} />
        </label>
      </div>
      <label className={css.field}><span>{t('workbench.unitPrice')}</span>
        <input type="number" min="0" step="0.01" value={unitPrice} onChange={(event) => { setUnitPrice(event.target.value) }} disabled={busy} />
      </label>
      <label className={css.field}><span>{t('workbench.note')}</span>
        <input value={note} onChange={(event) => { setNote(event.target.value) }} disabled={busy} />
      </label>
      {localError !== null && <p className={css.fieldError} role="alert">{localError}</p>}
      <p className={css.meta}>{t('workbench.source', { source: t(`workbench.source.${door.source}`), confidence: t(`workbench.confidence.${door.confidence}`) })}</p>
      <div className={css.editorActions}>
        <button type="button" className={css.actionButtonPrimary} onClick={() => { submit() }} disabled={busy}>{t('workbench.save')}</button>
        <button type="button" className={css.actionButton} onClick={() => { submit('confirmed') }} disabled={busy || door.status === 'confirmed'}>{t('workbench.confirm')}</button>
        <button type="button" className={css.actionButton} onClick={() => { submit('ignored') }} disabled={busy || door.status === 'ignored'}>{t('workbench.ignore')}</button>
        {door.status !== 'pending' && <button type="button" className={css.actionButton} onClick={() => { submit('pending') }} disabled={busy}>{t('workbench.restore')}</button>}
        <button type="button" className={css.actionButton} onClick={onDelete} disabled={busy}>{t('workbench.delete')}</button>
      </div>
    </section>
  )
}

const statusClass: Readonly<Record<CadDoorStatus, string | undefined>> = {
  pending: css.statusPending, confirmed: css.statusConfirmed, ignored: css.statusIgnored,
}

function QuoteSettingsForm({
  settings, t, busy, onSave,
}: {
  settings: CadQuoteSettings
  t: Translator
  busy: boolean
  onSave: (settings: Partial<CadQuoteSettings>) => void
}): ReactNode {
  const [tax, setTax] = useState(String(settings.taxRatePct))
  const [discount, setDiscount] = useState(String(settings.discountPct))
  const [installation, setInstallation] = useState(String(settings.installationPerDoor))
  const [remark, setRemark] = useState(settings.remark)
  const submit = (): void => {
    onSave({ taxRatePct: Number(tax) || 0, discountPct: Number(discount) || 0, installationPerDoor: Number(installation) || 0, remark })
  }
  return (
    <section className={css.settings} aria-label={t('workbench.settingsTitle')}>
      <h3 className={css.sectionTitle}>{t('workbench.settingsTitle')}</h3>
      <div className={css.settingsGrid}>
        <label className={css.field}><span>{t('workbench.taxRate')}</span><input type="number" min="0" max="100" value={tax} onChange={(event) => { setTax(event.target.value) }} disabled={busy} /></label>
        <label className={css.field}><span>{t('workbench.discount')}</span><input type="number" min="0" max="100" value={discount} onChange={(event) => { setDiscount(event.target.value) }} disabled={busy} /></label>
        <label className={css.field}><span>{t('workbench.installation')}</span><input type="number" min="0" step="0.01" value={installation} onChange={(event) => { setInstallation(event.target.value) }} disabled={busy} /></label>
      </div>
      <label className={css.field}><span>{t('workbench.remark')}</span><input value={remark} onChange={(event) => { setRemark(event.target.value) }} disabled={busy} /></label>
      <button type="button" className={css.actionButton} onClick={submit} disabled={busy}>{t('workbench.saveSettings')}</button>
    </section>
  )
}

function QuoteSummaryPanel({ quote, t, onExport }: { quote: CadQuoteSummary; t: Translator; onExport: () => void }): ReactNode {
  return (
    <section className={css.quote} aria-label={t('workbench.quote')}>
      <div className={css.quoteHead}>
        <h3 className={css.sectionTitle}>{t('workbench.quote')}</h3>
        <button type="button" className={css.actionButton} onClick={onExport} disabled={quote.lines.length === 0}>{t('workbench.export')}</button>
      </div>
      <p className={css.meta}>{t('workbench.quoteHint')}</p>
      <dl className={css.totals}>
        <div><dt>{t('workbench.quoteSubtotal')}</dt><dd>{moneyText(quote.subtotal)}</dd></div>
        <div><dt>{t('workbench.quoteDiscount')}</dt><dd>{moneyText(-quote.discount)}</dd></div>
        <div><dt>{t('workbench.quoteInstallation')}</dt><dd>{moneyText(quote.installation)}</dd></div>
        <div><dt>{t('workbench.quoteTax')}</dt><dd>{moneyText(quote.tax)}</dd></div>
        <div className={css.totalRow}><dt>{t('workbench.quoteTotal')}</dt><dd>{moneyText(quote.total)}</dd></div>
      </dl>
      <p className={css.meta}>{t('workbench.quoteArea', { area: quote.areaM2.toFixed(2), doors: quote.doorCount })}</p>
      {quote.unpricedCount > 0 && <p className={css.warn}><IconWarningOutlineRegular size={14} /><span>{t('workbench.unpriced', { count: quote.unpricedCount })}</span></p>}
    </section>
  )
}

function CsvDownload({ detail, t }: { detail: CadCaseDetail; t: Translator }): void {
  const quote = detail.quote
  const quoteLineById = new Map(quote.lines.map(line => [line.doorId, line]))
  const header = [
    t('workbench.csvType'), t('workbench.csvWidth'), t('workbench.csvHeight'), t('workbench.csvQuantity'),
    t('workbench.csvUnitPrice'), t('workbench.csvAmount'),
  ]
  const cell = (value: string | number | null): string => {
    const text = value === null ? '' : String(value)
    return `"${text.replace(/"/g, '""')}"`
  }
  const rows = detail.case.doors.filter(door => door.status === 'confirmed').map((door) => {
    const line = quoteLineById.get(door.id)
    return [door.type, door.widthMm, door.heightMm, door.quantity, door.unitPrice, line?.amount ?? 0].map(cell).join(',')
  })
  const csv = `\uFEFF${header.map(cell).join(',')}\n${rows.join('\n')}\n`
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `${detail.case.name || 'cad-quotation'}.csv`
  link.click()
  URL.revokeObjectURL(url)
}

/** @param props - framework-injected translation and store props. @returns the full quotation workbench. */
export function CadWorkbenchPage({ t }: CadWorkbenchPageProps): ReactNode {
  const [cases, setCases] = useState<CadCaseSummary[]>([])
  const [detail, setDetail] = useState<CadCaseDetail | null>(null)
  const [phase, setPhase] = useState<Phase>('boot')
  const [failure, setFailure] = useState<string | null>(null)
  const [selectedDoorId, setSelectedDoorId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [renderZoom, setRenderZoom] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const [viewerSize, setViewerSize] = useState({ width: 0, height: 0 })
  const inputRef = useRef<HTMLInputElement>(null)
  const viewerRef = useRef<HTMLDivElement>(null)
  const panRef = useRef<{ pointerId: number; x: number; y: number; offsetX: number; offsetY: number } | null>(null)
  const requestSeq = useRef(0)
  const pageHeadingId = useId()
  const previewHeadingId = useId()
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; requestSeq.current++ }
  }, [])

  useEffect(() => {
    const status = { cancelled: false }
    const isCancelled = (): boolean => status.cancelled
    void (async () => {
      try {
        const list = await listCadCases()
        if (isCancelled()) return
        setCases(list)
        const first = list[0]
        if (first !== undefined) {
          const loaded = await getCadCase(first.id)
          if (isCancelled()) return
          setDetail(loaded)
          setSelectedDoorId(loaded.case.doors[0]?.id ?? null)
        }
      } catch (error) {
        if (!isCancelled()) setFailure(failureText(error, t))
      } finally {
        if (!isCancelled()) setPhase('idle')
      }
    })()
    return () => { status.cancelled = true }
  }, [t])

  const busy = phase === 'saving' || phase === 'uploading' || phase === 'creating'

  const adopt = useCallback((next: CadCaseDetail, select?: string | null): void => {
    setDetail(next)
    setCases(previous => [summarizeCadCase(next.case), ...previous.filter(item => item.id !== next.case.id)]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)))
    if (select !== undefined) setSelectedDoorId(select)
    else setSelectedDoorId(previous => previous !== null && next.case.doors.some(door => door.id === previous)
      ? previous : next.case.doors[0]?.id ?? null)
  }, [])

  const openCase = async (id: string): Promise<void> => {
    const current = ++requestSeq.current
    setPhase('loading')
    setFailure(null)
    try {
      const loaded = await getCadCase(id)
      if (!mounted.current || current !== requestSeq.current) return
      adopt(loaded, loaded.case.doors[0]?.id ?? null)
      setZoom(1)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const createCase = async (): Promise<void> => {
    const current = ++requestSeq.current
    setPhase('creating')
    setFailure(null)
    try {
      const created = await createCadCase({ name: t('workbench.newCaseName', { n: cases.length + 1 }) })
      if (!mounted.current || current !== requestSeq.current) return
      adopt(created, null)
      setZoom(1)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const uploadFile = async (file: File): Promise<void> => {
    if (detail === null) return
    if (!/\.(?:dxf|dwg)$/i.test(file.name)) { setFailure(t('error.unsupported')); return }
    if (file.size > CAD_MAX_FILE_BYTES) { setFailure(t('error.tooLarge', { size: fileSizeText(CAD_MAX_FILE_BYTES) })); return }
    const caseId = detail.case.id
    const current = ++requestSeq.current
    setPhase('uploading')
    setFailure(null)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const next = await uploadCadDrawing(caseId, file.name, bytes)
      if (!mounted.current || current !== requestSeq.current) return
      adopt(next, next.case.doors[0]?.id ?? null)
      setZoom(1)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const acceptFile = (file: File): void => { void uploadFile(file) }

  const loadSample = (): void => {
    const bytes = new TextEncoder().encode(SAMPLE_DXF)
    void uploadFile(new File([bytes], t('demo.fileName')))
  }

  const saveMeta = async (patch: { name?: string; customer?: string }): Promise<void> => {
    if (detail === null) return
    const current = ++requestSeq.current
    setPhase('saving')
    setFailure(null)
    try {
      const next = await patchCadCase(detail.case.id, patch)
      if (mounted.current && current === requestSeq.current) adopt(next)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const saveDoor = async (doorId: string, draft: CadDoorDraft): Promise<void> => {
    if (detail === null) return
    const current = ++requestSeq.current
    setPhase('saving')
    setFailure(null)
    try {
      const next = await updateCadDoor(detail.case.id, doorId, draft)
      if (mounted.current && current === requestSeq.current) adopt(next, doorId)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const removeDoor = async (doorId: string): Promise<void> => {
    if (detail === null) return
    const current = ++requestSeq.current
    setPhase('saving')
    setFailure(null)
    try {
      const next = await deleteCadDoor(detail.case.id, doorId)
      if (mounted.current && current === requestSeq.current) adopt(next, null)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const addBlankDoor = async (): Promise<void> => {
    if (detail === null) return
    const current = ++requestSeq.current
    setPhase('saving')
    setFailure(null)
    try {
      const added = await addCadDoor(detail.case.id, {
        type: t('workbench.newDoorName', { n: detail.case.doors.length + 1 }), widthMm: null, heightMm: null,
        quantity: 1, unitPrice: null, status: 'pending', source: 'manual', confidence: 'manual', note: '',
      })
      if (mounted.current && current === requestSeq.current) adopt(added.detail, added.doorId)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const saveSettings = async (settings: Partial<CadQuoteSettings>): Promise<void> => {
    if (detail === null) return
    const current = ++requestSeq.current
    setPhase('saving')
    setFailure(null)
    try {
      const next = await patchCadCase(detail.case.id, { quoteSettings: settings })
      if (mounted.current && current === requestSeq.current) adopt(next)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const removeCase = async (): Promise<void> => {
    if (detail === null) return
    const current = ++requestSeq.current
    setPhase('saving')
    setFailure(null)
    try {
      await deleteCadCase(detail.case.id)
      if (!mounted.current || current !== requestSeq.current) return
      const remaining = cases.filter(item => item.id !== detail.case.id)
      setCases(remaining)
      setDetail(null)
      setSelectedDoorId(null)
      setZoom(1)
      if (remaining[0] !== undefined) void openCase(remaining[0].id)
    } catch (error) {
      if (mounted.current && current === requestSeq.current) setFailure(failureText(error, t))
    } finally {
      if (mounted.current && current === requestSeq.current) setPhase('idle')
    }
  }

  const previewSvg = detail?.preview ?? null
  const previewUrl = useSvgUrl(previewSvg)
  const viewBox = detail?.case.drawing?.viewBox ?? null
  const previewAspect = viewBox === null ? null : viewBox[2] / viewBox[3]
  const calloutOccupancy = useMemo(
    () => previewSvg !== null && viewBox !== null ? buildCadCalloutOccupancy(previewSvg, viewBox) : null,
    [previewSvg, viewBox],
  )
  const calloutLayout = useMemo(
    () => viewBox === null ? null : layoutCadCallouts(detail?.case.doors ?? [], viewBox, calloutOccupancy),
    [detail?.case.doors, viewBox, calloutOccupancy],
  )
  useEffect(() => {
    const element = viewerRef.current
    if (element === null) return
    const measure = (): void => { setViewerSize({ width: element.clientWidth, height: element.clientHeight }) }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [previewSvg, previewUrl])
  // 100% means the drawing fills the viewer width; taller sheets scroll through a transform layer.
  const fitWidth = previewAspect !== null && viewerSize.width > 0 ? viewerSize.width : null
  const fitHeight = fitWidth === null || previewAspect === null ? null : fitWidth / previewAspect
  const stageWidth = fitWidth === null ? null : fitWidth * zoom
  const stageHeight = fitHeight === null ? null : fitHeight * zoom
  const rasterWidth = fitWidth === null ? null : fitWidth * renderZoom
  const rasterHeight = fitHeight === null ? null : fitHeight * renderZoom
  const rasterScale = zoom / renderZoom

  const constrainOffset = (x: number, y: number, scale: number): { x: number; y: number } => {
    if (fitWidth === null || fitHeight === null) return { x, y }
    const scaledWidth = fitWidth * scale
    const scaledHeight = fitHeight * scale
    const xInside = Math.min(0, Math.max(viewerSize.width - scaledWidth, x))
    const yInside = Math.min(0, Math.max(viewerSize.height - scaledHeight, y))
    return {
      x: scaledWidth <= viewerSize.width ? (viewerSize.width - scaledWidth) / 2 : xInside,
      y: scaledHeight <= viewerSize.height ? (viewerSize.height - scaledHeight) / 2 : yInside,
    }
  }

  useEffect(() => {
    if (fitWidth === null || fitHeight === null) return
    setZoom(1)
    setRenderZoom(1)
    setOffset(constrainOffset(0, 0, 1))
  }, [previewUrl, viewerSize.width, viewerSize.height, previewAspect])

  // Keep rapid zoom changes on the transform layer; rasterize only after zoom input stays idle.
  useEffect(() => {
    if (renderZoom === zoom) return
    const timer = window.setTimeout(() => { setRenderZoom(zoom) }, RASTERIZE_DELAY_MS)
    return () => { window.clearTimeout(timer) }
  }, [zoom, renderZoom])

  const zoomTo = (target: number, clientX: number | null, clientY: number | null): void => {
    const next = Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, target)) * 100) / 100
    if (next === zoom) return
    const element = viewerRef.current
    if (element === null || fitWidth === null) { setZoom(next); return }
    const rect = element.getBoundingClientRect()
    const localX = clientX === null ? element.clientWidth / 2 : clientX - rect.left
    const localY = clientY === null ? element.clientHeight / 2 : clientY - rect.top
    const anchorX = (localX - offset.x) / zoom
    const anchorY = (localY - offset.y) / zoom
    setOffset(constrainOffset(localX - anchorX * next, localY - anchorY * next, next))
    setZoom(next)
  }
  const zoomIn = (): void => { zoomTo(zoom + 0.25, null, null) }
  const zoomOut = (): void => { zoomTo(zoom - 0.25, null, null) }
  const fitView = (): void => {
    if (fitWidth === null || fitHeight === null) return
    const next = Math.max(MIN_ZOOM, Math.min(1, viewerSize.height / fitHeight))
    setZoom(next)
    setOffset({ x: (viewerSize.width - fitWidth * next) / 2, y: (viewerSize.height - fitHeight * next) / 2 })
  }
  useEffect(() => {
    const element = viewerRef.current
    if (element === null) return
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
      const factor = Math.exp(-Math.max(-240, Math.min(240, delta)) * 0.001)
      zoomTo(zoom * factor, event.clientX, event.clientY)
    }
    element.addEventListener('wheel', handleWheel, { passive: false })
    return () => { element.removeEventListener('wheel', handleWheel) }
  }, [zoom, offset, previewUrl, viewerSize.width, viewerSize.height])

  const selectedDoor = detail?.case.doors.find(door => door.id === selectedDoorId) ?? null
  const drawing = detail?.case.drawing ?? null

  const beginPan = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 && event.button !== 1) return
    if (event.button === 0 && event.target instanceof Element && event.target.closest('button') !== null) return
    if (viewerRef.current === null) return
    panRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, offsetX: offset.x, offsetY: offset.y }
    setPanning(true)
    event.currentTarget.setPointerCapture(event.pointerId)
    event.preventDefault()
  }
  const movePan = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const pan = panRef.current
    if (pan === null || pan.pointerId !== event.pointerId) return
    setOffset(constrainOffset(pan.offsetX + event.clientX - pan.x, pan.offsetY + event.clientY - pan.y, zoom))
  }
  const endPan = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const pan = panRef.current
    if (pan === null || pan.pointerId !== event.pointerId) return
    panRef.current = null
    setPanning(false)
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch (_pointerCapture) { /* capture may already be released */ }
  }

  const handleDoorSave = useCallback((draft: CadDoorDraft): void => {
    if (selectedDoorId !== null) void saveDoor(selectedDoorId, draft)
  }, [selectedDoorId, detail, t])
  const handleDoorDelete = useCallback((): void => {
    if (selectedDoorId !== null) void removeDoor(selectedDoorId)
  }, [selectedDoorId, detail, t])
  const handleExport = useCallback((): void => {
    if (detail !== null) CsvDownload({ detail, t })
  }, [detail, t])
  const handleSettingsSave = useCallback((settings: Partial<CadQuoteSettings>): void => {
    void saveSettings(settings)
  }, [detail, t])
  const handleAddBlankDoor = useCallback((): void => { void addBlankDoor() }, [detail, t])
  const handleNewCase = useCallback((): void => { void createCase() }, [cases.length, t])
  const handleOpenCase = useCallback((id: string): void => { void openCase(id) }, [t])
  const handleRemoveCase = useCallback((): void => { void removeCase() }, [detail, cases, t])
  const handleChooseFile = useCallback((): void => { inputRef.current?.click() }, [])
  const handleLoadSample = useCallback((): void => { loadSample() }, [detail, t])
  const handleWorkflowApplied = useCallback((next: CadCaseDetail): void => { adopt(next) }, [adopt])

  const markerClusters = clusterDoorAnchors(detail?.case.doors ?? [], stageWidth, stageHeight)

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy' }
  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const file = event.dataTransfer.files[0]
    if (file !== undefined) acceptFile(file)
  }

  return (
    <div className={css.page}>
      <div className={css.pageScroll}>
        <div className={css.pageContent}>
          <header className={css.heading}>
            <div className={css.eyebrow}><IconSparkleRegular size={12} /><span>{t('page.eyebrow')}</span></div>
            <h1 id={pageHeadingId}>{t('page.title')}</h1>
            <p className={css.description}>{t('page.description')}</p>
          </header>
          {failure !== null && (
            <p className={css.failure} role="alert"><IconWarningOutlineRegular size={14} /><span>{failure}</span></p>
          )}
          {phase === 'boot' ? (
            <p className={css.loading} role="status"><IconLoadingOutlineRegular className={css.spinner} size={16} />{t('workbench.loading')}</p>
          ) : (
            <div className={css.shell}>
              <aside className={css.caseRail} aria-label={t('workbench.cases')}>
                <div className={css.railHead}>
                  <h2 className={css.railTitle}>{t('workbench.cases')}</h2>
                  <button type="button" className={css.actionButton} onClick={handleNewCase} disabled={busy}>{t('workbench.newCase')}</button>
                </div>
                {cases.length === 0 ? <p className={css.meta}>{t('workbench.noCases')}</p> : (
                  <div className={css.caseList}>
                    {cases.map(item => (
                      <button key={item.id} type="button" className={clsx(css.caseCard, detail?.case.id === item.id && css.caseCardActive)}
                        aria-current={detail?.case.id === item.id ? 'true' : undefined} onClick={() => { handleOpenCase(item.id) }} disabled={busy}>
                        <span className={css.caseName}>{item.name}</span>
                        <span className={css.caseMeta}>{item.fileName ?? t('workbench.noDrawing')}</span>
                        <span className={css.caseMeta}>{t('workbench.caseTotals', { doors: item.doorCount, total: moneyText(item.total) })}</span>
                      </button>
                    ))}
                  </div>
                )}
              </aside>
              <div className={css.workArea}>
                {detail === null ? (
                  <section className={css.blank}>
                    <div className={css.dropArt} aria-hidden="true"><CadGlyph size={28} /></div>
                    <h2 className={css.dropTitle}>{t('workbench.noCaseTitle')}</h2>
                    <p className={css.dropHint}>{t('workbench.noCaseHint')}</p>
                    <button type="button" className={css.actionButtonPrimary} onClick={handleNewCase} disabled={busy}>{t('workbench.newCase')}</button>
                  </section>
                ) : (
                  <>
                    <section className={css.caseHeader} aria-label={t('workbench.caseHeader')}>
                      <div className={css.caseIdentity}>
                        <label className={css.titleField}><span>{t('workbench.caseName')}</span>
                          <input defaultValue={detail.case.name} key={`${detail.case.id}:${detail.case.name}`}
                            onBlur={(event) => {
                              const value = event.currentTarget.value.trim()
                              if (value !== '' && value !== detail.case.name) void saveMeta({ name: value })
                            }} aria-label={t('workbench.caseName')} disabled={busy} />
                        </label>
                        <label className={css.titleField}><span>{t('workbench.customer')}</span>
                          <input defaultValue={detail.case.customer} key={`${detail.case.id}:${detail.case.customer}`}
                            placeholder={t('workbench.customerPlaceholder')}
                            onBlur={(event) => {
                              const value = event.currentTarget.value.trim()
                              if (value !== detail.case.customer) void saveMeta({ customer: value })
                            }} aria-label={t('workbench.customer')} disabled={busy} />
                        </label>
                      </div>
                      <div className={css.caseActions}>
                        <input ref={inputRef} className={css.fileInput} type="file" accept=".dxf,.dwg"
                          aria-label={t('intake.browse')} disabled={busy} onChange={(event) => {
                            const file = event.currentTarget.files?.[0]
                            event.currentTarget.value = ''
                            if (file !== undefined) acceptFile(file)
                          }} />
                        <button type="button" className={css.actionButtonPrimary}
                          onClick={handleChooseFile} disabled={busy}>
                          {phase === 'uploading' ? t('workbench.uploading') : t('workbench.upload')}
                        </button>
                        <button type="button" className={css.actionButton} onClick={handleRemoveCase} disabled={busy}>{t('workbench.deleteCase')}</button>
                      </div>
                    </section>
                    <div className={css.workspace} onDragOver={onDragOver} onDrop={onDrop}>
                      <section className={css.canvasPanel} aria-label={t('workbench.drawing')}>
                        {drawing === null ? (
                          <div className={css.drop}>
                            <div className={css.dropArt} aria-hidden="true"><CadGlyph size={30} /></div>
                            <h2 className={css.dropTitle}>{t('intake.title')}</h2>
                            <p className={css.dropHint}>{t('intake.hint')}</p>
                            <div className={css.dropActions}>
                              <button type="button" className={css.actionButtonPrimary} onClick={handleChooseFile} disabled={busy}>{t('intake.browse')}</button>
                              <button type="button" className={css.actionButton} onClick={handleLoadSample} disabled={busy}>{t('intake.demo')}</button>
                            </div>
                            <p className={css.formats}>{t('intake.formats')}</p>
                          </div>
                        ) : (
                          <>
                            <div className={css.fileRow}>
                              <span className={css.fileGlyph} aria-hidden="true"><IconLayersOutlineRegular size={18} /></span>
                              <span className={css.fileName}>{drawing.fileName}</span>
                              <span className={css.fileSize}>{fileSizeText(drawing.fileSize)}</span>
                              <span className={css.fileTag}>{t(drawing.format === 'dwg' ? 'result.dwg' : 'result.dxf')}
                                {drawing.dxfVersion !== null ? ` · ${drawing.dxfVersion}` : ''}</span>
                            </div>
                            {detail.preview !== null && previewUrl !== null && (
                              <div className={css.viewer}>
                                <div className={css.viewerHead}>
                                  <h2 id={previewHeadingId} className={css.sectionTitle}>{t('preview.title')}</h2>
                                  <div className={css.viewerTools}>
                                    <button type="button" className={css.zoomButton} aria-label={t('preview.zoomOut')} onClick={zoomOut} disabled={zoom <= MIN_ZOOM}>−</button>
                                    <span className={css.zoomValue} aria-live="polite">{Math.round(zoom * 100)}%</span>
                                    <button type="button" className={css.zoomButton} aria-label={t('preview.zoomIn')} onClick={zoomIn} disabled={zoom >= MAX_ZOOM}>+</button>
                                    <button type="button" className={css.fitButton} onClick={fitView}>{t('preview.fit')}</button>
                                  </div>
                                </div>
                                <p className={css.meta}>{t('workbench.viewerHint')}</p>
                                <div className={clsx(css.viewerCanvas, panning && css.viewerPanning)} ref={viewerRef}
                                  onPointerDown={beginPan} onPointerMove={movePan} onPointerUp={endPan} onPointerCancel={endPan}>
                                  <div className={css.viewerFit}>
                                    <div className={css.viewerStage}
                                      style={rasterWidth === null || rasterHeight === null
                                        ? { width: '100%', height: '100%' }
                                        : { width: rasterWidth, height: rasterHeight, transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${rasterScale})` }}>
                                      <img className={css.viewerImage} src={previewUrl} alt={t('preview.alt', { name: drawing.fileName })} draggable={false} />
                                      {calloutLayout !== null && rasterWidth !== null && calloutLayout.columns.length > 0 && (
                                        <CadCalloutOverlay layout={calloutLayout} rasterWidth={rasterWidth}
                                          selectedDoorId={selectedDoorId} onSelect={setSelectedDoorId} />
                                      )}
                                      {markerClusters.map(cluster => (
                                        <button key={`${cluster.doorId}:${cluster.x.toFixed(4)}:${cluster.y.toFixed(4)}`} type="button"
                                          className={clsx(css.doorMarker, cluster.doorId === selectedDoorId && css.doorMarkerSelected)}
                                          aria-label={t(cluster.count > 1 ? 'workbench.markerLabelMany' : 'workbench.markerLabel', { type: cluster.type, index: cluster.doorIndex + 1, count: cluster.count })}
                                          title={t(cluster.count > 1 ? 'workbench.markerLabelMany' : 'workbench.markerLabel', { type: cluster.type, index: cluster.doorIndex + 1, count: cluster.count })}
                                          aria-pressed={cluster.doorId === selectedDoorId}
                                          style={{ left: `${cluster.x * 100}%`, top: `${cluster.y * 100}%`, transform: `translate(-50%, -50%) scale(${renderZoom / zoom})` }}
                                          onClick={() => { setSelectedDoorId(cluster.doorId) }}>
                                          {cluster.doorIndex + 1}
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                </div>
                              </div>
                            )}
                            {detail.preview === null && drawing.format === 'dxf' && <p className={css.note}>{t('workbench.dxfNoPreview')}</p>}
                            {drawing.extractionUnavailable === true && <p className={css.warn}><IconWarningOutlineRegular size={14} /><span>{t('result.extractionFailed')}</span></p>}
                            <p className={css.summary}>{t('result.summary', { doors: drawing.totalDoors, types: drawing.typeCount })}</p>
                            {drawing.unknownSizeTypes > 0 && (
                              <p className={css.warn}><IconWarningOutlineRegular size={14} /><span>{t('result.unknownSizes', { types: drawing.unknownSizeTypes })}</span></p>
                            )}
                          </>
                        )}
                      </section>
                      <section className={css.reviewPanel} aria-label={t('workbench.review')}>
                        <div className={css.reviewHead}>
                          <div><h2 className={css.sectionTitle}>{t('workbench.review')}</h2>
                            <p className={css.meta}>{t('workbench.reviewCounts', { pending: detail.quote.pendingCount, confirmed: detail.quote.confirmedCount, ignored: detail.quote.ignoredCount })}</p></div>
                          <div className={css.reviewActions}>
                            <button type="button" className={css.actionButton} onClick={handleAddBlankDoor} disabled={busy}>{t('workbench.addDoor')}</button>
                          </div>
                        </div>
                        <div className={css.reviewBody}>
                          {detail.case.doors.length === 0 ? <p className={css.meta}>{t('workbench.emptyDoors')}</p> : (
                            <div className={css.doorList}>
                              {detail.case.doors.map(door => (
                                <button key={door.id} type="button" className={clsx(css.doorRow, door.id === selectedDoorId && css.doorRowActive)} aria-pressed={door.id === selectedDoorId}
                                  onClick={() => { setSelectedDoorId(door.id) }} disabled={busy}>
                                  <span className={css.doorType}>{door.type}</span>
                                  <span className={css.doorDims}>{door.widthMm === null ? '—' : door.widthMm} × {door.heightMm === null ? '—' : door.heightMm} {t('workbench.mm')}</span>
                                  <span className={css.doorQty}>×{door.quantity}</span>
                                  <span className={clsx(css.badge, statusClass[door.status])}>{t(`workbench.status.${door.status}`)}</span>
                                </button>
                              ))}
                            </div>
                          )}
                          {selectedDoor !== null && (
                            <DoorEditor key={`${selectedDoor.id}:${selectedDoor.updatedAt}`} door={selectedDoor} t={t} busy={busy}
                              onSave={handleDoorSave} onDelete={handleDoorDelete} />
                          )}
                        </div>
                      </section>
                    </div>
                    <div className={css.lower}>
                      <QuoteSummaryPanel quote={detail.quote} t={t} onExport={handleExport} />
                      <QuoteSettingsForm key={`${detail.case.id}:${detail.case.updatedAt}`} settings={detail.case.quoteSettings} t={t} busy={busy}
                        onSave={handleSettingsSave} />
                    </div>
                    <CadWorkflowPanel key={detail.case.id} caseId={detail.case.id} hasDrawing={detail.case.drawing !== null} t={t}
                      onApplied={handleWorkflowApplied} />
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
