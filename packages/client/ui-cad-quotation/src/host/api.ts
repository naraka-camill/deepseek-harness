/** Authenticated JSON and binary API for CAD quotation cases. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { CadDwgReadError, type CadDwgReader } from './dwg-reader.ts'
import { CadQuotationNotFound, type CadQuotationStore } from './store.ts'
import { CadParseError, decodeCadText, parseCadBytes } from '../client/cad/parser.ts'
import type { CadDoorDraft, CadDoorSource, CadQuoteSettings } from '../domain.ts'
import { CAD_API_PREFIX, CAD_MAX_FILE_BYTES } from '../shared.ts'
import { CadWorkflowError, runCadQuoteWorkflow } from './workflow-engine.ts'
import type { CadWorkflowOptions } from '../workflow.ts'
import { readDxfExtents, viewBoxFromExtents, viewBoxFromReport } from './dxf-extents.ts'

const MAX_JSON_BYTES = 1024 * 1024

/** Machine-coded API failure returned to the client. */
export class CadQuotationApiError extends Error {
  /** @param status - HTTP status. @param code - stable code for the client. */
  constructor(readonly status: number, readonly code: string) {
    super(code)
    this.name = 'CadQuotationApiError'
  }
}

type Logger = { warn(message: string, error?: unknown): void }

/**
 * Write one JSON response with no-store caching.
 * @param res - Node response.
 * @param status - HTTP status.
 * @param payload - JSON-serializable body.
 */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textField(value: unknown, name: string, limit = 200): string {
  if (typeof value !== 'string') throw new CadQuotationApiError(400, `invalid-${name}`)
  const text = value.trim()
  if (text.length > limit) throw new CadQuotationApiError(400, `invalid-${name}`)
  return text
}

function numberOf(value: unknown, name: string, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new CadQuotationApiError(400, `invalid-${name}`)
  }
  return value
}

function numberOrNull(value: unknown, name: string, min: number, max: number): number | null {
  if (value === null) return null
  return numberOf(value, name, min, max)
}

/**
 * Validate a partial quote-settings body.
 * @param value - untrusted JSON.
 * @returns validated fields.
 */
export function parseQuoteSettings(value: unknown): Partial<CadQuoteSettings> {
  if (!isRecord(value)) throw new CadQuotationApiError(400, 'invalid-quoteSettings')
  const result: { taxRatePct?: number; discountPct?: number; installationPerDoor?: number; remark?: string } = {}
  if (value.taxRatePct !== undefined) result.taxRatePct = numberOf(value.taxRatePct, 'taxRatePct', 0, 100)
  if (value.discountPct !== undefined) result.discountPct = numberOf(value.discountPct, 'discountPct', 0, 100)
  if (value.installationPerDoor !== undefined) result.installationPerDoor = numberOf(value.installationPerDoor, 'installationPerDoor', 0, 1_000_000)
  if (value.remark !== undefined) result.remark = textField(value.remark, 'remark', 2000)
  return result
}

/**
 * Validate a door draft from HTTP or an Agent tool.
 * @param value - untrusted object.
 * @returns validated fields.
 */
export function parseDoorDraft(value: unknown): CadDoorDraft {
  if (!isRecord(value)) throw new CadQuotationApiError(400, 'invalid-door')
  const draft: {
    type?: string
    widthMm?: number | null
    heightMm?: number | null
    quantity?: number
    unitPrice?: number | null
    status?: 'pending' | 'confirmed' | 'ignored'
    source?: CadDoorSource
    confidence?: 'high' | 'medium' | 'low' | 'manual'
    note?: string
  } = {}
  if (value.type !== undefined) draft.type = textField(value.type, 'type', 200)
  if (value.widthMm !== undefined) draft.widthMm = numberOrNull(value.widthMm, 'widthMm', 0, 100_000)
  if (value.heightMm !== undefined) draft.heightMm = numberOrNull(value.heightMm, 'heightMm', 0, 100_000)
  if (value.quantity !== undefined) draft.quantity = numberOf(value.quantity, 'quantity', 1, 100_000, true)
  if (value.unitPrice !== undefined) draft.unitPrice = numberOrNull(value.unitPrice, 'unitPrice', 0, 1_000_000_000)
  if (value.status !== undefined) {
    if (value.status !== 'pending' && value.status !== 'confirmed' && value.status !== 'ignored') throw new CadQuotationApiError(400, 'invalid-status')
    draft.status = value.status
  }
  if (value.source !== undefined) {
    if (value.source !== 'block' && value.source !== 'annotation' && value.source !== 'manual') throw new CadQuotationApiError(400, 'invalid-source')
    draft.source = value.source
  }
  if (value.confidence !== undefined) {
    if (value.confidence !== 'high' && value.confidence !== 'medium' && value.confidence !== 'low' && value.confidence !== 'manual') throw new CadQuotationApiError(400, 'invalid-confidence')
    draft.confidence = value.confidence
  }
  if (value.note !== undefined) draft.note = textField(value.note, 'note', 2000)
  return draft
}

function parseCasePatch(value: unknown): { name?: string; customer?: string; quoteSettings?: Partial<CadQuoteSettings> } {
  if (!isRecord(value)) throw new CadQuotationApiError(400, 'invalid-case')
  const patch: { name?: string; customer?: string; quoteSettings?: Partial<CadQuoteSettings> } = {}
  if (value.name !== undefined) patch.name = textField(value.name, 'name', 200)
  if (value.customer !== undefined) patch.customer = textField(value.customer, 'customer', 200)
  if (value.quoteSettings !== undefined) patch.quoteSettings = parseQuoteSettings(value.quoteSettings)
  return patch
}

function parseWorkflowOptions(value: unknown): Partial<CadWorkflowOptions> {
  if (!isRecord(value)) throw new CadQuotationApiError(400, 'invalid-workflow-options')
  const options: { autoConfirm?: boolean; annotate?: boolean; taxRatePct?: number; discountPct?: number; installationPerDoor?: number } = {}
  if (value.autoConfirm !== undefined) {
    if (typeof value.autoConfirm !== 'boolean') throw new CadQuotationApiError(400, 'invalid-autoConfirm')
    options.autoConfirm = value.autoConfirm
  }
  if (value.annotate !== undefined) {
    if (typeof value.annotate !== 'boolean') throw new CadQuotationApiError(400, 'invalid-annotate')
    options.annotate = value.annotate
  }
  if (value.taxRatePct !== undefined) options.taxRatePct = numberOf(value.taxRatePct, 'taxRatePct', 0, 100)
  if (value.discountPct !== undefined) options.discountPct = numberOf(value.discountPct, 'discountPct', 0, 100)
  if (value.installationPerDoor !== undefined) options.installationPerDoor = numberOf(value.installationPerDoor, 'installationPerDoor', 0, 1_000_000)
  return options
}

async function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array | null> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.byteLength
    if (total > limit) {
      req.resume()
      return null
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const bytes = await readBody(req, MAX_JSON_BYTES)
  if (bytes === null) throw new CadQuotationApiError(413, 'too-large')
  if (bytes.byteLength === 0) return {}
  try { return JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown } catch (_invalidJson) {
    throw new CadQuotationApiError(400, 'invalid-json')
  }
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('allow', allow)
  sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
}

function fileFormat(fileName: string): 'dxf' | 'dwg' {
  if (/\.dwg$/i.test(fileName)) return 'dwg'
  if (/\.dxf$/i.test(fileName)) return 'dxf'
  throw new CadQuotationApiError(400, 'unsupported-file')
}

/**
 * Handle one request below the CAD API prefix.
 * @param req - Node request.
 * @param res - Node response.
 * @param store - case persistence service.
 * @param reader - DWG reader.
 * @param logger - host logger for unexpected failures.
 * @returns completion after the response is written.
 */
export async function handleCadQuotationApi(
  req: IncomingMessage, res: ServerResponse, store: CadQuotationStore,
  reader: CadDwgReader, logger: Logger,
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const suffix = url.pathname.startsWith(CAD_API_PREFIX) ? url.pathname.slice(CAD_API_PREFIX.length) : ''
    const segments = suffix.split('/').filter(Boolean)
    const method = req.method ?? 'GET'
    /** @returns case detail or throws 404. */
    const detail = (id: string) => {
      const found = store.getCase(id)
      if (found === undefined) throw new CadQuotationApiError(404, 'not-found')
      return found
    }
    if (segments[0] === 'workflows' && segments[1] !== undefined) {
      const run = store.getWorkflowRun(segments[1])
      if (run === undefined) throw new CadQuotationApiError(404, 'not-found')
      if (segments.length === 2 && method === 'GET') { sendJson(res, 200, { ok: true, run }); return }
      if (segments.length === 3 && segments[2] === 'annotation' && method === 'GET') {
        const annotated = store.getAnnotatedDxf(run.id)
        if (annotated === null) throw new CadQuotationApiError(404, 'annotation-not-found')
        res.statusCode = 200
        res.setHeader('content-type', 'application/dxf; charset=utf-8')
        res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(run.annotation.fileName ?? 'quotation.dxf')}`)
        res.setHeader('cache-control', 'no-store')
        res.end(annotated)
        return
      }
      throw new CadQuotationApiError(404, 'not-found')
    }
    if (segments[0] !== 'cases' || segments.length === 0) throw new CadQuotationApiError(404, 'not-found')
    if (segments.length === 1) {
      if (method === 'GET') { sendJson(res, 200, { ok: true, cases: store.listCases() }); return }
      if (method === 'POST') {
        const body = await readJson(req)
        if (!isRecord(body)) throw new CadQuotationApiError(400, 'invalid-case')
        const name = body.name === undefined ? undefined : textField(body.name, 'name', 200)
        const customer = body.customer === undefined ? undefined : textField(body.customer, 'customer', 200)
        const created = store.createCase({ ...(name !== undefined ? { name } : {}), ...(customer !== undefined ? { customer } : {}) })
        sendJson(res, 200, { ok: true, detail: detail(created.id) })
        return
      }
      methodNotAllowed(res, 'GET, POST'); return
    }
    const id = segments[1] ?? ''
    if (segments.length === 2) {
      if (method === 'GET') { sendJson(res, 200, { ok: true, detail: detail(id) }); return }
      if (method === 'PATCH') { store.patchCase(id, parseCasePatch(await readJson(req))); sendJson(res, 200, { ok: true, detail: detail(id) }); return }
      if (method === 'DELETE') { store.deleteCase(id); sendJson(res, 200, { ok: true }); return }
      methodNotAllowed(res, 'GET, PATCH, DELETE'); return
    }
    if (segments[2] === 'drawing' && segments.length === 3 && method === 'POST') {
      const fileName = url.searchParams.get('fileName')?.trim() ?? ''
      if (fileName.length === 0 || fileName.length > 260) throw new CadQuotationApiError(400, 'invalid-fileName')
      const format = fileFormat(fileName)
      const bytes = await readBody(req, CAD_MAX_FILE_BYTES)
      if (bytes === null) throw new CadQuotationApiError(413, 'too-large')
      if (bytes.byteLength === 0) throw new CadQuotationApiError(400, 'missing-file')
      let report: ReturnType<typeof parseCadBytes> | null
      let svg: string | null = null
      let dxfText: string | null = null
      let viewBox: readonly [number, number, number, number] | null = null
      if (format === 'dwg') {
        const result = await reader.read(bytes)
        report = result.report
        svg = result.svg
        dxfText = result.dxfText
      } else {
        report = parseCadBytes(bytes)
        dxfText = decodeCadText(bytes)
        const extents = readDxfExtents(dxfText)
        if (extents !== null) viewBox = viewBoxFromExtents(extents)
        else viewBox = viewBoxFromReport(report)
      }
      store.saveDrawing(id, {
        fileName, fileSize: bytes.byteLength, format, report, svg, sourceBytes: bytes, dxfText,
        ...(viewBox === null ? {} : { viewBox }),
      })
      sendJson(res, 200, { ok: true, detail: detail(id) })
      return
    }
    if (segments[2] === 'workflow' && segments.length === 3 && method === 'POST') {
      const body = await readJson(req)
      if (!isRecord(body)) throw new CadQuotationApiError(400, 'invalid-workflow')
      if (body.instruction !== undefined && (typeof body.instruction !== 'string' || body.instruction.length > 4000)) {
        throw new CadQuotationApiError(400, 'invalid-instruction')
      }
      const instruction = typeof body.instruction === 'string' ? body.instruction : ''
      const options = body.options === undefined ? undefined : parseWorkflowOptions(body.options)
      const run = runCadQuoteWorkflow(store, id, { instruction, ...(options === undefined ? {} : { options }) })
      sendJson(res, 200, { ok: true, run, detail: detail(id) })
      return
    }
    if (segments[2] === 'workflows' && segments.length === 3 && method === 'GET') {
      detail(id)
      sendJson(res, 200, { ok: true, runs: store.listWorkflowRuns(id) })
      return
    }
    if (segments[2] === 'doors' && segments.length === 3 && method === 'POST') {
      const added = store.addDoor(id, parseDoorDraft(await readJson(req)))
      sendJson(res, 200, { ok: true, detail: detail(id), doorId: added.doorId })
      return
    }
    if (segments[2] === 'doors' && segments.length === 4) {
      const doorId = segments[3] ?? ''
      if (method === 'PATCH') {
        store.updateDoor(id, doorId, parseDoorDraft(await readJson(req)))
        sendJson(res, 200, { ok: true, detail: detail(id) }); return
      }
      if (method === 'DELETE') { store.deleteDoor(id, doorId); sendJson(res, 200, { ok: true, detail: detail(id) }); return }
      methodNotAllowed(res, 'PATCH, DELETE'); return
    }
    throw new CadQuotationApiError(404, 'not-found')
  } catch (error) {
    if (error instanceof CadQuotationApiError) { sendJson(res, error.status, { ok: false, code: error.code }); return }
    if (error instanceof CadQuotationNotFound) { sendJson(res, 404, { ok: false, code: 'not-found' }); return }
    if (error instanceof CadDwgReadError) { sendJson(res, 422, { ok: false, code: error.code }); return }
    if (error instanceof CadParseError) { sendJson(res, 422, { ok: false, code: error.code }); return }
    if (error instanceof CadWorkflowError) { sendJson(res, error.code === 'case-not-found' ? 404 : 400, { ok: false, code: error.code }); return }
    logger.warn('ui-cad-quotation: API request failed', error)
    sendJson(res, 500, { ok: false, code: 'internal-error' })
  }
}

export { sendJson }
