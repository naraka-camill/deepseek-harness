/** Durable JSON store, content-addressed attachments, extraction orchestration, and immutable audit runs. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative } from 'node:path'
import {
  findStandardRow, resolveTravelFacts,
  type TravelAuditCase, type TravelAuditRun, type TravelCaseDetail, type TravelCaseSummary,
  type TravelClaimParse, type TravelExtractWarning, type TravelFileKind, type TravelFileRecord,
  type TravelInvoiceCategory, type TravelInvoiceRecord, type TravelManualFacts, type TravelResolvedFacts,
  type TravelStandardSnapshot,
} from '../domain.ts'
import {
  TRAVEL_AUDIT_FILE_EXTENSIONS, TRAVEL_AUDIT_MAX_FILE_BYTES, TRAVEL_AUDIT_MAX_IMPORT_FILES, TRAVEL_AUDIT_MAX_IMPORT_TOTAL_BYTES,
  type TravelAttendanceSummaryView,
} from '../shared.ts'
import { digestJson, runTravelAudit } from './engine.ts'
import {
  TravelExtractError, extractImageEvidence, extractPdfEvidence, guessFileKind, parseTravelClaimWorkbook, parseTravelStandardWorkbook,
} from './extract.ts'

interface StoredState {
  readonly version: 1
  readonly standard: TravelStandardSnapshot | null
  readonly cases: readonly TravelAuditCase[]
  readonly runs: readonly TravelAuditRun[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStoredState(value: unknown): value is StoredState {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.cases) || !Array.isArray(value.runs)) return false
  return value.standard === null || isRecord(value.standard)
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Atomic replace through a process-unique temporary sibling. */
function writeAtomic(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, data)
    renameSync(temporary, path)
  } catch (error) {
    if (existsSync(temporary)) rmSync(temporary, { force: true })
    throw error
  }
}

/** Typed absence raised by lookup methods for HTTP mapping. */
export class TravelAuditNotFound extends Error {
  /** @param kind - missing record kind. @param id - record id. */
  constructor(readonly kind: 'case' | 'run' | 'file', readonly id: string) {
    super(`${kind} not found: ${id}`)
    this.name = 'TravelAuditNotFound'
  }
}

/** Stable validation and IO failures raised by the store. */
export type TravelAuditErrorCode =
  | 'standard-unreadable'
  | 'directory-unreadable'
  | 'directory-too-large'
  | 'unsupported-file'
  | 'file-too-large'
  | 'empty-file'
  | 'invalid-file'

/** Typed store failure with a machine code for the API and Agent tools. */
export class TravelAuditError extends Error {
  /** @param code - stable failure code. */
  constructor(readonly code: TravelAuditErrorCode) {
    super(code)
    this.name = 'TravelAuditError'
  }
}

function cleanPathSegment(value: string): string {
  return value.replace(/[\u0000-\u001f]/gu, '_').trim()
}

function cleanRelativePath(raw: string, fallback: string): string {
  const value = raw.replace(/\\/gu, '/')
  const parts = value.split('/').filter(part => part !== '' && part !== '.' && part !== '..').map(cleanPathSegment)
  const path = parts.join('/')
  return (path === '' ? cleanPathSegment(fallback) : path).slice(0, 500)
}

function cleanFileName(rawName: string, fallbackPath: string): string {
  const slash = rawName.replace(/\\/gu, '/').split('/').pop() ?? basename(fallbackPath.replace(/\\/gu, '/'))
  return cleanPathSegment(slash === '' ? 'file' : slash).slice(0, 260)
}

function supportedExtension(name: string): boolean {
  return TRAVEL_AUDIT_FILE_EXTENSIONS.includes(extname(name).toLowerCase() as typeof TRAVEL_AUDIT_FILE_EXTENSIONS[number])
}

function enrichApplicantFromFileName(
  claim: TravelClaimParse, fileName: string, standard: TravelStandardSnapshot | null,
): TravelClaimParse {
  if (claim.applicant !== '' || standard === null) return claim
  const candidates = [...new Set(standard.rows.map(row => row.name.trim()).filter(name => name.length >= 2 && fileName.includes(name)))]
  return candidates.length === 1 ? { ...claim, applicant: candidates[0] ?? '' } : claim
}

/** One uploaded source file input. Bytes are written content-addressed before the case record changes. */
export interface TravelFileUpload {
  readonly name: string
  readonly relativePath?: string
  readonly bytes: Uint8Array
}

/** Manual invoice input supplied by the workbench when a scan cannot be read deterministically. */
export interface TravelManualInvoiceInput {
  readonly fileId: string
  readonly category: TravelInvoiceCategory
  readonly total: number
  readonly invoiceNo?: string
  readonly invoiceDate?: string
}

/**
 * Own the travel-audit state file, attachment blobs, standards snapshot, and run history.
 * All mutations build the next immutable state, atomically persist it, and only then replace memory.
 */
export class TravelAuditStore {
  private state: StoredState | null = null

  /** @param root - directory holding state.json and files/. */
  constructor(private readonly root: string) {}

  private get stateFile(): string { return join(this.root, 'state.json') }
  private blobPath(digest: string): string { return join(this.root, 'files', digest) }

  private load(): StoredState {
    if (this.state !== null) return this.state
    if (!existsSync(this.stateFile)) {
      this.state = { version: 1, standard: null, cases: [], runs: [] }
      return this.state
    }
    const parsed: unknown = JSON.parse(readFileSync(this.stateFile, 'utf8'))
    if (!isStoredState(parsed)) throw new Error('unsupported travel audit store file')
    this.state = parsed
    return parsed
  }

  private persist(next: StoredState): void {
    writeAtomic(this.stateFile, JSON.stringify(next, null, 2) + '\n')
    this.state = next
  }

  private replaceCase(id: string, update: (item: TravelAuditCase) => TravelAuditCase): TravelAuditCase {
    const state = this.load()
    const index = state.cases.findIndex(item => item.id === id)
    if (index === -1) throw new TravelAuditNotFound('case', id)
    const nextCase = update(state.cases[index] as TravelAuditCase)
    const cases = [...state.cases]
    cases[index] = nextCase
    this.persist({ ...state, cases })
    return nextCase
  }

  private detailOf(state: StoredState, item: TravelAuditCase): TravelCaseDetail {
    const facts: TravelResolvedFacts = resolveTravelFacts(item.claim, item.manual)
    return { case: item, facts, standardRow: findStandardRow(state.standard, facts.applicant) }
  }

  /** List saved cases newest first. @returns compact case summaries. */
  listCases(): TravelCaseSummary[] {
    const state = this.load()
    return [...state.cases]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map((item): TravelCaseSummary => {
        const facts = resolveTravelFacts(item.claim, item.manual)
        const runs = state.runs.filter(run => run.caseId === item.id)
        const last = runs[runs.length - 1]
        return {
          id: item.id, name: item.name,
          applicant: facts.applicant || item.manual.applicant || '',
          updatedAt: item.updatedAt, fileCount: item.files.length, invoiceCount: item.invoices.length,
          claimedTotal: facts.claimedTotal, conclusion: last?.conclusion ?? null,
          lastAuditedAt: last?.createdAt ?? null,
        }
      })
  }

  /** Read one case with effective facts and matched standard row.
   * @param id - case id.
   * @returns case detail or undefined.
   */
  getCase(id: string): TravelCaseDetail | undefined {
    const state = this.load()
    const item = state.cases.find(entry => entry.id === id)
    return item === undefined ? undefined : this.detailOf(state, item)
  }

  /** Read the current standards snapshot.
   * @returns uploaded standards, or null when none was imported.
   */
  getStandard(): TravelStandardSnapshot | null {
    return this.load().standard
  }

  /** List immutable audit runs newest first.
   * @param caseId - optional owning case id.
   * @returns run records in reverse insertion order.
   */
  listRuns(caseId?: string): TravelAuditRun[] {
    return [...this.load().runs].filter(run => caseId === undefined || run.caseId === caseId).reverse()
  }

  /** Read one immutable run.
   * @param id - run id.
   * @returns run record or undefined.
   */
  getRun(id: string): TravelAuditRun | undefined {
    return this.load().runs.find(run => run.id === id)
  }

  /** Create and persist an empty case.
   * @param input - optional name and applicant.
   * @returns the created case detail.
   */
  createCase(input: { name?: string; applicant?: string } = {}): TravelCaseDetail {
    const now = new Date().toISOString()
    const item: TravelAuditCase = {
      id: randomUUID(), name: input.name?.trim() || 'Travel audit', createdAt: now, updatedAt: now,
      files: [], invoices: [], claim: null, manual: input.applicant === undefined ? {} : { applicant: input.applicant.trim() },
    }
    const state = this.load()
    this.persist({ ...state, cases: [...state.cases, item] })
    return this.detailOf(this.load(), item)
  }

  /** Update case name or manual audit overrides.
   * @param id - case id.
   * @param patch - optional name, partial manual facts, or manual reset.
   * @returns updated case detail.
   */
  patchCase(id: string, patch: { name?: string; manual?: TravelManualFacts | null }): TravelCaseDetail {
    const now = new Date().toISOString()
    const next = this.replaceCase(id, (item) => {
      if (patch.manual === null) return { ...item, ...(patch.name === undefined ? {} : { name: patch.name }), manual: {}, updatedAt: now }
      if (patch.manual === undefined) return { ...item, ...(patch.name === undefined ? {} : { name: patch.name }), updatedAt: now }
      const previous = item.manual
      const manual: TravelManualFacts = { ...previous, ...patch.manual }
      if (patch.manual.amounts !== undefined) manual.amounts = { ...previous.amounts, ...patch.manual.amounts }
      return { ...item, ...(patch.name === undefined ? {} : { name: patch.name }), manual, updatedAt: now }
    })
    return this.detailOf(this.load(), next)
  }

  /** Store the latest XiaoBu attendance summary for reference display; it does not enter audit inputs.
   * @param id - owning case id.
   * @param attendance - normalized attendance summary.
   * @returns refreshed case detail.
   */
  setAttendance(id: string, attendance: TravelAttendanceSummaryView): TravelCaseDetail {
    const now = new Date().toISOString()
    const next = this.replaceCase(id, item => ({ ...item, attendance, updatedAt: now }))
    return this.detailOf(this.load(), next)
  }

  /** Remember the DingTalk approval creation time used for workspace folder naming.
   * @param id - owning case id.
   * @param createdAt - approval initiation timestamp from DingTalk.
   * @returns refreshed case detail.
   */
  setApprovalCreatedAt(id: string, createdAt: string): TravelCaseDetail {
    const next = this.replaceCase(id, item => ({ ...item, approvalCreatedAt: createdAt, updatedAt: item.updatedAt }))
    return this.detailOf(this.load(), next)
  }

  /** Re-run stored-file extraction so parser improvements reach existing cases without reimporting them.
   * Manual invoice entries are retained; failed re-extraction keeps the previous derived data for that file.
   * @param id - owning case id.
   * @returns refreshed detail, or undefined when the case does not exist.
   */
  async reextractCase(id: string): Promise<TravelCaseDetail | undefined> {
    const state = this.load()
    const current = state.cases.find(item => item.id === id)
    if (current === undefined) return undefined
    let claim = current.claim
    const invoices = current.invoices.filter(invoice => invoice.source === 'manual')
    const files: TravelFileRecord[] = []
    for (const file of current.files) {
      const bytes = this.getFileBytes(id, file.id)?.bytes
      const extension = extname(file.name).toLowerCase()
      if (bytes === undefined) { files.push(file); continue }
      if (extension === '.xlsx') {
        try {
          const parsed = await parseTravelClaimWorkbook(bytes, file.name)
          if (parsed !== null) {
            claim = enrichApplicantFromFileName(parsed, `${file.name} ${file.relativePath}`, state.standard)
            files.push({ ...file, kind: 'claim' })
          } else files.push(file)
        } catch (_unreadableClaimWorkbook) {
          files.push(file)
        }
      } else if (extension === '.pdf') {
        try {
          const result = await extractPdfEvidence(bytes, file.id, file.name, file.relativePath)
          const { warnings: _previousWarnings, summaryTotal: _previousSummaryTotal, ...baseFile } = file
          files.push({
            ...baseFile, kind: result.kind,
            ...(result.summaryTotal === undefined ? {} : { summaryTotal: result.summaryTotal }),
            ...(result.warnings.length === 0 ? {} : { warnings: result.warnings }),
          })
          invoices.push(...result.invoices)
          if (result.claim !== undefined) {
            if (claim === null || claim.fileName === file.name) {
              claim = enrichApplicantFromFileName(result.claim, `${file.name} ${file.relativePath}`, state.standard)
            }
          } else if (claim !== null && claim.fileName === file.name) {
            claim = null
          }
        } catch (_unreadablePdf) {
          files.push(file)
          invoices.push(...current.invoices.filter(invoice => invoice.fileId === file.id && invoice.source !== 'manual'))
        }
      } else if (/\.(?:jpe?g|png|webp)$/iu.test(file.name)) {
        try {
          const result = await extractImageEvidence(bytes, file.id, file.name, file.relativePath, file.ocrText)
          const { warnings: _previousWarnings, ...baseFile } = file
          files.push({
            ...baseFile, kind: result.kind,
            ...(result.warnings.length === 0 ? {} : { warnings: result.warnings }),
            ...(result.ocrText === '' ? {} : { ocrText: result.ocrText }),
          })
          invoices.push(...result.invoices)
          if (result.claim !== null && (claim === null || claim.fileName === file.name)) {
            claim = enrichApplicantFromFileName(result.claim, `${file.name} ${file.relativePath}`, state.standard)
          }
        } catch (_unreadableImage) {
          files.push(file)
        }
      } else files.push(file)
    }
    const nextCase: TravelAuditCase = { ...current, files, invoices, claim }
    const cases = [...state.cases]
    cases[cases.findIndex(item => item.id === id)] = nextCase
    this.persist({ ...state, cases })
    return this.detailOf(this.load(), nextCase)
  }

  /** Record the absolute file paths of a fresh workspace export without changing audit inputs or ordering.
   * @param id - owning case id.
   * @param paths - map from file id to the copied workspace file path.
   * @returns refreshed case detail.
   */
  setWorkspacePaths(id: string, paths: Readonly<Record<string, string>>): TravelCaseDetail {
    const next = this.replaceCase(id, item => ({
      ...item,
      files: item.files.map(file => paths[file.id] === undefined ? file : { ...file, workspacePath: paths[file.id] as string }),
    }))
    return this.detailOf(this.load(), next)
  }

  /** Remove a case and its run records; content-addressed blobs stay for other cases. */
  deleteCase(id: string): void {
    const state = this.load()
    const exists = state.cases.some(item => item.id === id)
    if (!exists) throw new TravelAuditNotFound('case', id)
    this.persist({
      ...state, cases: state.cases.filter(item => item.id !== id), runs: state.runs.filter(run => run.caseId !== id),
    })
  }

  /**
   * Import and classify one attachment, extract deterministic invoice/claim facts, and update the case.
   * Re-uploading identical bytes is a no-op.
   * @param caseId - owning case id.
   * @param upload - original name, optional relative path, and bytes.
   * @returns refreshed detail and whether the file was added.
   */
  async addFile(caseId: string, upload: TravelFileUpload): Promise<{ detail: TravelCaseDetail; added: boolean }> {
    const bytes = upload.bytes
    if (bytes.byteLength === 0) throw new TravelAuditError('empty-file')
    if (bytes.byteLength > TRAVEL_AUDIT_MAX_FILE_BYTES) throw new TravelAuditError('file-too-large')
    const originalName = upload.name.trim()
    if (originalName === '') throw new TravelAuditError('invalid-file')
    const relativePath = cleanRelativePath(upload.relativePath ?? originalName, originalName)
    const name = cleanFileName(originalName, relativePath)
    if (!supportedExtension(name)) throw new TravelAuditError('unsupported-file')
    const digest = sha256(bytes)
    const stateAtStart = this.load()
    const caseAtStart = stateAtStart.cases.find(item => item.id === caseId)
    if (caseAtStart === undefined) throw new TravelAuditNotFound('case', caseId)
    if (caseAtStart.files.some(file => file.sha256 === digest)) {
      return { detail: this.detailOf(stateAtStart, caseAtStart), added: false }
    }
    const fileId = randomUUID()
    const now = new Date().toISOString()
    writeAtomic(this.blobPath(digest), bytes)
    const extension = extname(name).toLowerCase()
    let kind: TravelFileKind = guessFileKind(name, relativePath)
    let warnings: TravelExtractWarning[] = []
    let summaryTotal: number | null | undefined
    let claimParse: TravelClaimParse | null = null
    let extractedClaim: TravelClaimParse | null = null
    let ocrText: string | undefined
    let invoices: TravelInvoiceRecord[] = []
    if (extension === '.xlsx') {
      claimParse = await parseTravelClaimWorkbook(bytes, name)
      kind = claimParse === null ? 'other' : 'claim'
      if (claimParse !== null) warnings = [...claimParse.warnings]
    } else if (extension === '.pdf') {
      const result = await extractPdfEvidence(bytes, fileId, name, relativePath)
      kind = result.kind
      invoices = result.invoices
      warnings = result.warnings
      summaryTotal = result.summaryTotal
      extractedClaim = result.claim ?? null
    } else if (/\.(?:jpe?g|png|webp)$/iu.test(name)) {
      const result = await extractImageEvidence(bytes, fileId, name, relativePath)
      kind = result.kind
      invoices = result.invoices
      warnings = result.warnings
      extractedClaim = result.claim
      ocrText = result.ocrText
    }
    const state = this.load()
    const index = state.cases.findIndex(item => item.id === caseId)
    if (index === -1) throw new TravelAuditNotFound('case', caseId)
    const current = state.cases[index] as TravelAuditCase
    // Another request may have added the same content while extraction was running.
    if (current.files.some(file => file.sha256 === digest)) {
      return { detail: this.detailOf(state, current), added: false }
    }
    const file: TravelFileRecord = {
      id: fileId, name, relativePath, size: bytes.byteLength, sha256: digest, addedAt: now, kind,
      ...(summaryTotal === undefined ? {} : { summaryTotal }),
      ...(warnings.length === 0 ? {} : { warnings }),
      ...(ocrText === undefined || ocrText === '' ? {} : { ocrText }),
    }
    const existingInvoices = current.invoices.filter(invoice => invoice.fileId !== fileId)
    let claim = current.claim
    if (claimParse !== null) {
      const standard = state.standard
      claim = enrichApplicantFromFileName(claimParse, `${name} ${relativePath}`, standard)
    } else if (extractedClaim !== null && claim === null) {
      claim = enrichApplicantFromFileName(extractedClaim, `${name} ${relativePath}`, state.standard)
    }
    const nextCase: TravelAuditCase = {
      ...current, files: [...current.files, file], invoices: [...existingInvoices, ...invoices],
      claim, updatedAt: now,
    }
    const cases = [...state.cases]
    cases[index] = nextCase
    this.persist({ ...state, cases })
    return { detail: this.detailOf(this.load(), nextCase), added: true }
  }

  /**
   * Import every supported regular file under a local directory, bounded in count and total bytes.
   * Symlinks and archives are skipped; unsupported files are counted as skipped.
   * @param caseId - owning case id.
   * @param directory - absolute directory path on the host.
   * @returns refreshed detail, import counts, and a sample of skipped relative paths.
   */
  async importDirectory(caseId: string, directory: string): Promise<{
    detail: TravelCaseDetail
    imported: number
    skipped: number
    skippedNames: string[]
  }> {
    if (this.getCase(caseId) === undefined) throw new TravelAuditNotFound('case', caseId)
    let isDirectory = false
    try { isDirectory = statSync(directory).isDirectory() } catch { isDirectory = false }
    if (!isDirectory) throw new TravelAuditError('directory-unreadable')
    const files: Array<{ fullPath: string; relativePath: string; size: number }> = []
    let totalBytes = 0
    const walk = (current: string): void => {
      const entries = readdirSync(current, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const fullPath = join(current, entry.name)
        if (entry.isDirectory()) { walk(fullPath); continue }
        if (!entry.isFile()) continue
        if (!supportedExtension(entry.name)) continue
        const size = statSync(fullPath).size
        if (size > TRAVEL_AUDIT_MAX_FILE_BYTES) continue
        files.push({ fullPath, relativePath: relative(directory, fullPath).replace(/\\/gu, '/'), size })
        totalBytes += size
        if (files.length > TRAVEL_AUDIT_MAX_IMPORT_FILES || totalBytes > TRAVEL_AUDIT_MAX_IMPORT_TOTAL_BYTES) {
          throw new TravelAuditError('directory-too-large')
        }
      }
    }
    walk(directory)
    let imported = 0
    let skipped = 0
    const skippedNames: string[] = []
    for (const entry of files) {
      try {
        const bytes = new Uint8Array(readFileSync(entry.fullPath))
        const result = await this.addFile(caseId, { name: basename(entry.fullPath), relativePath: entry.relativePath, bytes })
        if (result.added) imported += 1
        else { skipped += 1; skippedNames.push(entry.relativePath) }
      } catch (error) {
        if (error instanceof TravelExtractError) {
          skipped += 1
          skippedNames.push(entry.relativePath)
          continue
        }
        throw error
      }
    }
    const detail = this.getCase(caseId)
    if (detail === undefined) throw new TravelAuditNotFound('case', caseId)
    return { detail, imported, skipped, skippedNames: skippedNames.slice(0, 20) }
  }

  /**
   * Replace the current standards snapshot from XLSX bytes. The previous snapshot stays active if parsing fails.
   * @param fileName - original workbook name.
   * @param bytes - XLSX bytes.
   * @returns the persisted snapshot.
   */
  async setStandard(fileName: string, bytes: Uint8Array): Promise<TravelStandardSnapshot> {
    if (bytes.byteLength === 0) throw new TravelAuditError('empty-file')
    if (bytes.byteLength > TRAVEL_AUDIT_MAX_FILE_BYTES) throw new TravelAuditError('file-too-large')
    let parsed: Awaited<ReturnType<typeof parseTravelStandardWorkbook>>
    try {
      parsed = await parseTravelStandardWorkbook(bytes)
    } catch (error) {
      if (error instanceof TravelExtractError) throw new TravelAuditError('standard-unreadable')
      throw error
    }
    if (parsed.rows.length === 0 || parsed.warnings.includes('standard-header-missing')) {
      throw new TravelAuditError('standard-unreadable')
    }
    const digest = digestJson({ rows: parsed.rows, generalRules: parsed.generalRules })
    const sha = sha256(bytes)
    writeAtomic(this.blobPath(sha), bytes)
    const snapshot: TravelStandardSnapshot = {
      fileName: cleanFileName(fileName, fileName) || 'standards.xlsx', sha256: sha,
      importedAt: new Date().toISOString(), digest, rows: parsed.rows, generalRules: parsed.generalRules,
      warnings: parsed.warnings,
    }
    const state = this.load()
    this.persist({ ...state, standard: snapshot })
    return snapshot
  }

  /**
   * Append a manually transcribed invoice amount for a source file that could not be parsed automatically.
   * @param caseId - case id.
   * @param input - source file and verified invoice facts.
   * @returns refreshed case detail.
   */
  addManualInvoice(caseId: string, input: TravelManualInvoiceInput): TravelCaseDetail {
    const now = new Date().toISOString()
    const next = this.replaceCase(caseId, (item) => {
      const source = item.files.find(file => file.id === input.fileId)
      if (source === undefined) throw new TravelAuditNotFound('file', input.fileId)
      const record: TravelInvoiceRecord = {
        id: randomUUID(), fileId: source.id, fileName: source.name, page: null,
        invoiceNo: input.invoiceNo?.trim() || null, invoiceDate: input.invoiceDate?.trim() || null,
        total: Math.round(input.total * 100) / 100, category: input.category, source: 'manual', note: 'manual-entry',
      }
      const files = item.files.map(file => file.id === source.id ? { ...file, kind: 'invoice' as const } : file)
      return { ...item, files, invoices: [...item.invoices, record], updatedAt: now }
    })
    return this.detailOf(this.load(), next)
  }

  /**
   * Run the fixed audit pipeline against the current case and standard snapshot, then append the immutable run.
   * @param caseId - case id.
   * @returns the created run.
   */
  runAudit(caseId: string): TravelAuditRun {
    const state = this.load()
    const item = state.cases.find(entry => entry.id === caseId)
    if (item === undefined) throw new TravelAuditNotFound('case', caseId)
    const run = runTravelAudit(item, state.standard, randomUUID(), new Date().toISOString())
    this.persist({ ...state, runs: [...state.runs, run] })
    return run
  }

  /** Read one source file's bytes for an authenticated preview/download.
   * @param caseId - owning case id.
   * @param fileId - file id within the case.
   * @returns bytes and metadata, or undefined.
   */
  getFileBytes(caseId: string, fileId: string): { bytes: Buffer; fileName: string; contentType: string } | undefined {
    const item = this.load().cases.find(entry => entry.id === caseId)
    const file = item?.files.find(entry => entry.id === fileId)
    if (file === undefined) return undefined
    const path = this.blobPath(file.sha256)
    if (!existsSync(path)) return undefined
    const extension = extname(file.name).toLowerCase()
    const contentType = extension === '.pdf' ? 'application/pdf'
      : extension === '.xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : extension === '.jpg' || extension === '.jpeg' ? 'image/jpeg'
          : extension === '.png' ? 'image/png'
            : extension === '.webp' ? 'image/webp' : 'application/octet-stream'
    return { bytes: readFileSync(path), fileName: file.name, contentType }
  }
}
