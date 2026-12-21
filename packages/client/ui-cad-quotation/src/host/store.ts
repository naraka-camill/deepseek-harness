/** JSON-backed durable store for quotation cases, door lines, previews, workflow runs, and annotated DXF files. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CadDoorReport } from '../client/cad/types.ts'
import type { CadWorkflowRun } from '../workflow.ts'
import {
  DEFAULT_QUOTE_SETTINGS, computeCadQuote, doorItemsFromReport, summarizeCadCase,
  type CadCase, type CadCaseDetail, type CadCaseSummary, type CadDoorDraft, type CadDoorItem,
  type CadDrawingRecord, type CadQuoteSettings, type CadViewBox,
} from '../domain.ts'

interface StoreFile {
  readonly version: 1 | 2
  readonly cases: readonly CadCase[]
  readonly runs?: readonly CadWorkflowRun[]
}

function isStoreFile(value: unknown): value is StoreFile {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as { version?: unknown; cases?: unknown; runs?: unknown }
  return (record.version === 1 || record.version === 2) && Array.isArray(record.cases)
    && (record.runs === undefined || Array.isArray(record.runs))
}

/** Input accepted for the optional case metadata fields. */
export interface CadCasePatch {
  readonly name?: string
  readonly customer?: string
  readonly quoteSettings?: Partial<CadQuoteSettings>
}

/** Input accepted when a drawing revision has just been parsed. */
export interface CadDrawingUpload {
  readonly fileName: string
  readonly fileSize: number
  readonly format: 'dxf' | 'dwg'
  readonly report: CadDoorReport | null
  readonly svg: string | null
  /** Original uploaded bytes, persisted content-addressed for later audit and annotation. */
  readonly sourceBytes?: Uint8Array
  /** Decoded DXF or LibreDWG-exported DXF text used for deterministic annotation. */
  readonly dxfText?: string | null
  /** Drawing-space viewBox computed by the uploader when no SVG is present. */
  readonly viewBox?: CadViewBox | null
}

/** One atomic workflow commit: priced door lines, settings, the immutable run, and optional annotated DXF. */
export interface CadWorkflowCommit {
  readonly doors: readonly CadDoorItem[]
  readonly quoteSettings: CadQuoteSettings
  readonly run: CadWorkflowRun
  readonly annotatedDxf: string | null
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function readSvgViewBox(svg: string): CadViewBox | null {
  const match = /viewBox="([^"]+)"/.exec(svg.slice(0, 2000))
  const source = match?.[1]
  if (source === undefined) return null
  const parts = source.trim().split(/\s+/).map(Number)
  if (parts.length !== 4) return null
  const [x, y, width, height] = parts
  if (x === undefined || y === undefined || width === undefined || height === undefined) return null
  return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 ? [x, y, width, height] : null
}

function reportDoorKey(type: string, widthMm: number | null, heightMm: number | null): string {
  return `${type.trim().toUpperCase()}\u0000${widthMm ?? ''}\u0000${heightMm ?? ''}`
}

/** Preserve reviewed extracted rows by semantic key and keep manual rows when a drawing is uploaded again. */
function mergeReportDoors(
  previous: readonly CadDoorItem[], report: CadDoorReport, now: string, newId: () => string, viewBox: CadViewBox | null,
): CadDoorItem[] {
  const proposed = doorItemsFromReport(report, now, newId, viewBox)
  const oldByKey = new Map<string, CadDoorItem>()
  for (const door of previous) {
    if (door.source === 'manual') continue
    const key = reportDoorKey(door.type, door.widthMm, door.heightMm)
    if (!oldByKey.has(key)) oldByKey.set(key, door)
  }
  const merged = proposed.map((door) => {
    const old = oldByKey.get(reportDoorKey(door.type, door.widthMm, door.heightMm))
    if (old === undefined) return door
    return {
      ...door,
      id: old.id, status: old.status, unitPrice: old.unitPrice, note: old.note,
      createdAt: old.createdAt, confidence: old.confidence,
    }
  })
  return [...merged, ...previous.filter(door => door.source === 'manual')]
}

/** Write one file with an atomic replace and no shared temporary name. */
function writeAtomic(path: string, data: string | Uint8Array): void {
  mkdirSync(join(path, '..'), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, data)
    renameSync(temporary, path)
  } catch (error) {
    if (existsSync(temporary)) rmSync(temporary, { force: true })
    throw error
  }
}

/**
 * Own the cases file, content-addressed drawings/previews, workflow runs, and annotation files under one data directory.
 * Mutations commit in-memory state only after the atomic replacement has succeeded.
 */
export class CadQuotationStore {
  private cases: CadCase[] | null = null
  private runs: CadWorkflowRun[] | null = null

  /** @param root - directory holding cases.json, previews/, sources/, dxf/, and annotations/. */
  constructor(private readonly root: string) {}

  private get casesFile(): string { return join(this.root, 'cases.json') }
  private previewPath(id: string, digest: string | null | undefined): string {
    return digest === null || digest === undefined ? join(this.root, 'previews', `${id}.svg`) : join(this.root, 'previews', `${digest}.svg`)
  }
  private sourcePath(digest: string, format: 'dxf' | 'dwg'): string { return join(this.root, 'sources', `${digest}.${format}`) }
  private dxfPath(digest: string): string { return join(this.root, 'dxf', `${digest}.dxf`) }
  private annotationPath(runId: string): string { return join(this.root, 'annotations', `${runId}.dxf`) }

  private load(): CadCase[] {
    if (this.cases !== null) return this.cases
    if (!existsSync(this.casesFile)) { this.cases = []; this.runs = []; return this.cases }
    const parsed: unknown = JSON.parse(readFileSync(this.casesFile, 'utf8'))
    if (!isStoreFile(parsed)) throw new Error('unsupported CAD quotation store file')
    this.cases = parsed.cases.map(item => ({ ...item, doors: [...item.doors], quoteSettings: { ...item.quoteSettings } }))
    this.runs = parsed.runs === undefined ? [] : [...parsed.runs]
    return this.cases
  }

  private loadRuns(): CadWorkflowRun[] {
    this.load()
    return this.runs ?? []
  }

  private persist(): void {
    const cases = this.load()
    writeAtomic(this.casesFile, JSON.stringify({ version: 2, cases, runs: this.loadRuns() } satisfies StoreFile, null, 2) + '\n')
  }

  private commit(cases: CadCase[], runs?: CadWorkflowRun[]): void {
    const previousCases = this.load()
    const previousRuns = this.loadRuns()
    this.cases = cases
    if (runs !== undefined) this.runs = runs
    try {
      this.persist()
    } catch (error) {
      this.cases = previousCases
      this.runs = previousRuns
      throw error
    }
  }

  private replace(id: string, update: (item: CadCase) => CadCase): CadCase {
    const list = this.load()
    const index = list.findIndex(item => item.id === id)
    if (index === -1) throw new CadQuotationNotFound('case', id)
    const next = update(list[index] as CadCase)
    const cases = [...list]
    cases[index] = next
    this.commit(cases)
    return next
  }

  /** List saved cases newest first.
   * @returns compact case summaries.
   */
  listCases(): CadCaseSummary[] {
    return [...this.load()]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(summarizeCadCase)
  }

  /** Read one case with its computed quote and stored preview.
   * @param id - case id.
   * @returns the case detail, or undefined when absent.
   */
  getCase(id: string): CadCaseDetail | undefined {
    const item = this.load().find(entry => entry.id === id)
    if (item === undefined) return undefined
    return { case: item, quote: computeCadQuote(item.doors, item.quoteSettings), preview: this.getPreview(id) }
  }

  /** Read the stored DWG preview for a case.
   * @param id - case id.
   * @returns stored SVG text, or null when no preview exists.
   */
  getPreview(id: string): string | null {
    const item = this.load().find(entry => entry.id === id)
    const path = this.previewPath(id, item?.drawing?.previewDigest)
    return existsSync(path) ? readFileSync(path, 'utf8') : null
  }

  /** Read the decoded/exported DXF backing text for annotation.
   * @param id - case id.
   * @returns DXF text, or null when no backing text was persisted.
   */
  getDxfText(id: string): string | null {
    const digest = this.load().find(entry => entry.id === id)?.drawing?.sourceDigest
    if (digest === undefined) return null
    const path = this.dxfPath(digest)
    return existsSync(path) ? readFileSync(path, 'utf8') : null
  }

  /** Read the original uploaded drawing bytes.
   * @param id - case id.
   * @returns original bytes and metadata, or null when no source was persisted.
   */
  getSource(id: string): { bytes: Buffer; fileName: string; format: 'dxf' | 'dwg' } | null {
    const drawing = this.load().find(entry => entry.id === id)?.drawing
    if (drawing === null || drawing === undefined || drawing.sourceDigest === undefined) return null
    const path = this.sourcePath(drawing.sourceDigest, drawing.format)
    if (!existsSync(path)) return null
    return { bytes: readFileSync(path), fileName: drawing.fileName, format: drawing.format }
  }

  /** Read the annotated DXF produced by one workflow run.
   * @param runId - workflow run id.
   * @returns annotated DXF bytes, or null when the run has no annotation artifact.
   */
  getAnnotatedDxf(runId: string): Buffer | null {
    const path = this.annotationPath(runId)
    return existsSync(path) ? readFileSync(path) : null
  }

  /** List workflow runs newest first, optionally for one case.
   * @param caseId - optional owning case id.
   * @returns immutable run records.
   */
  listWorkflowRuns(caseId?: string): CadWorkflowRun[] {
    return [...this.loadRuns()]
      .filter(run => caseId === undefined || run.caseId === caseId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  /** Read one workflow run.
   * @param runId - workflow run id.
   * @returns run record, or undefined.
   */
  getWorkflowRun(runId: string): CadWorkflowRun | undefined {
    return this.loadRuns().find(run => run.id === runId)
  }

  /** Create and persist an empty quotation case.
   * @param input - optional initial name and customer.
   * @returns the created case.
   */
  createCase(input: { name?: string; customer?: string } = {}): CadCase {
    const now = new Date().toISOString()
    const item: CadCase = {
      id: randomUUID(), name: input.name?.trim() || 'Untitled quote', customer: input.customer?.trim() ?? '',
      createdAt: now, updatedAt: now, drawing: null, doors: [], quoteSettings: DEFAULT_QUOTE_SETTINGS,
    }
    this.commit([...this.load(), item])
    return item
  }

  /** Update a case's metadata or quote settings.
   * @param id - case id.
   * @param patch - name, customer, or financial settings.
   * @returns the updated case.
   */
  patchCase(id: string, patch: CadCasePatch): CadCase {
    return this.replace(id, item => ({
      ...item,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.customer !== undefined ? { customer: patch.customer } : {}),
      ...(patch.quoteSettings !== undefined ? { quoteSettings: { ...item.quoteSettings, ...patch.quoteSettings } } : {}),
      updatedAt: new Date().toISOString(),
    }))
  }

  /** Delete one case, its old preview, and its workflow runs.
   * @param id - case id.
   * @returns the removed case.
   */
  deleteCase(id: string): CadCase {
    const list = this.load()
    const index = list.findIndex(item => item.id === id)
    if (index === -1) throw new CadQuotationNotFound('case', id)
    const removed = list[index] as CadCase
    const cases = list.filter(item => item.id !== id)
    const runs = this.loadRuns().filter(run => run.caseId !== id)
    this.commit(cases, runs)
    const legacy = this.previewPath(id, null)
    if (existsSync(legacy)) rmSync(legacy, { force: true })
    return removed
  }

  /**
   * Replace the drawing metadata and seed review lines from its DXF report.
   * Reviewed block rows with the same type and nominal size, and all manual rows, keep their state and price.
   * When extraction is unavailable the previous door schedule is preserved rather than cleared.
   * @param id - case id.
   * @param upload - parsed drawing details.
   * @returns the updated case.
   */
  saveDrawing(id: string, upload: CadDrawingUpload): CadCase {
    const list = this.load()
    const index = list.findIndex(item => item.id === id)
    if (index === -1) throw new CadQuotationNotFound('case', id)
    const previous = list[index] as CadCase
    const now = new Date().toISOString()
    const viewBox = upload.viewBox !== undefined ? upload.viewBox
      : upload.svg === null ? null : readSvgViewBox(upload.svg)
    const sourceDigest = upload.sourceBytes === undefined ? previous.drawing?.sourceDigest : sha256(upload.sourceBytes)
    const dxfAvailable = upload.dxfText === undefined ? previous.drawing?.dxfAvailable ?? false : upload.dxfText !== null
    const previewDigest = upload.svg === null ? null : sha256(upload.svg)
    const report = upload.report
    const drawing: CadDrawingRecord = {
      fileName: upload.fileName, fileSize: upload.fileSize, format: upload.format, importedAt: now,
      dxfVersion: report?.dxfVersion ?? previous.drawing?.dxfVersion ?? null,
      unit: report?.unit ?? previous.drawing?.unit ?? 'unknown',
      totalDoors: report?.totalDoors ?? previous.drawing?.totalDoors ?? 0,
      insertCount: report?.insertCount ?? previous.drawing?.insertCount ?? 0,
      unknownSizeTypes: report?.unknownSizeTypes ?? previous.drawing?.unknownSizeTypes ?? 0,
      typeCount: report?.rows.length ?? previous.drawing?.typeCount ?? 0,
      hasPreview: upload.svg !== null, viewBox,
      ...(sourceDigest === undefined ? {} : { sourceDigest }),
      dxfAvailable,
      ...(previewDigest === null ? {} : { previewDigest }),
      ...(report === null ? { extractionUnavailable: true } : {}),
    }
    const next: CadCase = {
      ...previous, drawing,
      doors: report === null ? previous.doors : mergeReportDoors(previous.doors, report, now, () => randomUUID(), viewBox),
      quoteSettings: previous.quoteSettings, updatedAt: now,
    }
    if (upload.sourceBytes !== undefined && sourceDigest !== undefined) {
      writeAtomic(this.sourcePath(sourceDigest, upload.format), upload.sourceBytes)
    }
    if (upload.dxfText !== undefined && upload.dxfText !== null && sourceDigest !== undefined) {
      writeAtomic(this.dxfPath(sourceDigest), upload.dxfText)
    }
    if (upload.svg !== null && previewDigest !== null) {
      writeAtomic(this.previewPath(id, previewDigest), upload.svg)
    }
    const cases = [...list]
    cases[index] = next
    this.commit(cases)
    return next
  }

  /**
   * Commit one deterministic workflow result together with its case changes and annotated DXF.
   * The run is immutable and appended; the case changes and run record persist in one atomic replacement.
   * @param caseId - owning case id.
   * @param commit - updated door rows, settings, run, and optional annotated DXF text.
   * @returns the updated case.
   */
  saveWorkflowRun(caseId: string, commit: CadWorkflowCommit): CadCase {
    const list = this.load()
    const index = list.findIndex(item => item.id === caseId)
    if (index === -1) throw new CadQuotationNotFound('case', caseId)
    const previous = list[index] as CadCase
    if (commit.annotatedDxf !== null) writeAtomic(this.annotationPath(commit.run.id), commit.annotatedDxf)
    const next: CadCase = {
      ...previous, doors: commit.doors, quoteSettings: commit.quoteSettings, updatedAt: commit.run.createdAt,
    }
    const cases = [...list]
    cases[index] = next
    const runs = [...this.loadRuns().filter(run => run.id !== commit.run.id), commit.run]
    this.commit(cases, runs)
    return next
  }

  /** Append a reviewable door line generated from a draft or manual gesture.
   * @param id - case id.
   * @param draft - initial door fields.
   * @returns the updated case and the new door id.
   */
  addDoor(id: string, draft: CadDoorDraft): { case: CadCase; doorId: string } {
    const now = new Date().toISOString()
    const door: CadDoorItem = {
      id: randomUUID(), type: draft.type?.trim() || 'Door', widthMm: draft.widthMm ?? null,
      heightMm: draft.heightMm ?? null, quantity: draft.quantity ?? 1, unitPrice: draft.unitPrice ?? null,
      status: draft.status ?? 'pending', source: draft.source ?? 'manual',
      confidence: draft.confidence ?? 'manual', anchors: [], note: draft.note?.trim() ?? '',
      createdAt: now, updatedAt: now,
    }
    const updated = this.replace(id, item => ({ ...item, doors: [...item.doors, door], updatedAt: now }))
    return { case: updated, doorId: door.id }
  }

  /** Update one door line while preserving its identity and timestamps.
   * @param id - case id.
   * @param doorId - door line id.
   * @param patch - changed fields.
   * @returns the updated case.
   */
  updateDoor(id: string, doorId: string, patch: CadDoorDraft): CadCase {
    const now = new Date().toISOString()
    return this.replace(id, (item) => {
      const index = item.doors.findIndex(door => door.id === doorId)
      if (index === -1) throw new CadQuotationNotFound('door', doorId)
      const previous = item.doors[index] as CadDoorItem
      const next: CadDoorItem = { ...previous, ...patch, id: previous.id, createdAt: previous.createdAt, updatedAt: now }
      const doors = [...item.doors]
      doors[index] = next
      return { ...item, doors, updatedAt: now }
    })
  }

  /** Remove one door line from a case.
   * @param id - case id.
   * @param doorId - door line id.
   * @returns the updated case.
   */
  deleteDoor(id: string, doorId: string): CadCase {
    const now = new Date().toISOString()
    return this.replace(id, (item) => {
      const doors = item.doors.filter(door => door.id !== doorId)
      if (doors.length === item.doors.length) throw new CadQuotationNotFound('door', doorId)
      return { ...item, doors, updatedAt: now }
    })
  }
}

/** Typed absence raised by the store for HTTP mapping. */
export class CadQuotationNotFound extends Error {
  /** @param kind - missing record kind. @param id - record id. */
  constructor(readonly kind: 'case' | 'door', readonly id: string) {
    super(`${kind} not found: ${id}`)
    this.name = 'CadQuotationNotFound'
  }
}
