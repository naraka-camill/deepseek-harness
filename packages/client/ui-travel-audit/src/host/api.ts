/** Authenticated JSON and binary API for travel audit cases, standards, attachments, and runs. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute } from 'node:path'
import type { TravelClaimAmounts, TravelInvoiceCategory, TravelManualFacts } from '../domain.ts'
import { TRAVEL_AUDIT_API_PREFIX, TRAVEL_AUDIT_MAX_FILE_BYTES, type TravelDingTalkConnectorInput } from '../shared.ts'
import type { TravelBatchService } from './batch.ts'
import { TravelConnectorError, type TravelConnectorService } from './connectors.ts'
import { TravelExtractError } from './extract.ts'
import { TravelAuditError, TravelAuditNotFound, type TravelAuditStore } from './store.ts'
import { TravelWorkspaceError, type TravelWorkspaceService } from './workspace.ts'

const MAX_JSON_BYTES = 512 * 1024
const AMOUNT_KEYS = [
  'oilSubsidy', 'carAllowance', 'accommodation', 'toll', 'meal', 'transportSubsidy',
  'transportTickets', 'parking', 'other',
] as const satisfies readonly (keyof TravelClaimAmounts)[]

/** Machine-coded API failure returned to the client. */
export class TravelAuditApiError extends Error {
  /** @param status - HTTP status. @param code - stable code for the client. */
  constructor(readonly status: number, readonly code: string) {
    super(code)
    this.name = 'TravelAuditApiError'
  }
}

type Logger = { warn(message: string, error?: unknown): void }

/**
 * Write one JSON response with no-store caching.
 * @param res - Node response.
 * @param status - HTTP status.
 * @param payload - JSON-serializable body.
 */
export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textField(value: unknown, name: string, limit: number): string {
  if (typeof value !== 'string') throw new TravelAuditApiError(400, `invalid-${name}`)
  const text = value.trim()
  if (text.length > limit) throw new TravelAuditApiError(400, `invalid-${name}`)
  return text
}

function parseDingTalkConnectorInput(value: unknown): TravelDingTalkConnectorInput {
  if (!isRecord(value)) throw new TravelAuditApiError(400, 'invalid-connector-config')
  const allowed = new Set(['id', 'label', 'clientId', 'clientSecret', 'processCode', 'corpId'])
  if (Object.keys(value).some(key => !allowed.has(key))) throw new TravelAuditApiError(400, 'invalid-connector-config')
  let id: string | null = null
  if (value.id !== undefined && value.id !== null) {
    id = textField(value.id, 'connector-id', 100)
    if (id === '') throw new TravelAuditApiError(400, 'invalid-connector-config')
  }
  const label = textField(value.label, 'connector-label', 80)
  const clientId = textField(value.clientId, 'connector-client-id', 200)
  const clientSecret = value.clientSecret === undefined ? '' : textField(value.clientSecret, 'connector-client-secret', 500)
  const processCode = textField(value.processCode, 'connector-process-code', 200)
  const corpId = value.corpId === undefined ? '' : textField(value.corpId, 'connector-corp-id', 200)
  if (label === '' || clientId === '' || processCode === '' || (id === null && clientSecret === '')) {
    throw new TravelAuditApiError(400, 'invalid-connector-config')
  }
  return { id, label, clientId, clientSecret, processCode, corpId }
}

function numberOf(value: unknown, name: string, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new TravelAuditApiError(400, `invalid-${name}`)
  }
  return value
}

function numberOrNull(value: unknown, name: string, min: number, max: number, integer = false): number | null {
  if (value === null) return null
  return numberOf(value, name, min, max, integer)
}

function validDate(text: string): boolean {
  if (text === '') return true
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false
  const [year, month, day] = text.split('-').map(Number)
  if (year === undefined || month === undefined || day === undefined) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function parseDateField(value: unknown, name: string): string {
  const text = textField(value, name, 10)
  if (!validDate(text)) throw new TravelAuditApiError(400, `invalid-${name}`)
  return text
}

/**
 * Validate a partial set of manual audit overrides from an HTTP body.
 * @param value - untrusted JSON object.
 * @returns validated manual fields to merge over current overrides.
 */
export function parseManualFacts(value: unknown): TravelManualFacts {
  if (!isRecord(value)) throw new TravelAuditApiError(400, 'invalid-manual')
  const allowed = new Set([
    'applicant', 'department', 'travelStart', 'travelEnd', 'claimedTotal', 'nights', 'claimKm',
    'approvalKm', 'approvalTotal', 'missingAttendanceDays', 'amounts',
  ])
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new TravelAuditApiError(400, 'invalid-manual')
  const manual: TravelManualFacts = {}
  if (value.applicant !== undefined) manual.applicant = textField(value.applicant, 'applicant', 80)
  if (value.department !== undefined) manual.department = textField(value.department, 'department', 120)
  if (value.travelStart !== undefined) manual.travelStart = parseDateField(value.travelStart, 'travelStart')
  if (value.travelEnd !== undefined) manual.travelEnd = parseDateField(value.travelEnd, 'travelEnd')
  if (value.claimedTotal !== undefined) manual.claimedTotal = numberOrNull(value.claimedTotal, 'claimedTotal', 0, 1_000_000_000)
  if (value.nights !== undefined) manual.nights = numberOrNull(value.nights, 'nights', 0, 3650, true)
  if (value.claimKm !== undefined) manual.claimKm = numberOrNull(value.claimKm, 'claimKm', 0, 100_000_000)
  if (value.approvalKm !== undefined) manual.approvalKm = numberOrNull(value.approvalKm, 'approvalKm', 0, 100_000_000)
  if (value.approvalTotal !== undefined) manual.approvalTotal = numberOrNull(value.approvalTotal, 'approvalTotal', 0, 1_000_000_000)
  if (value.missingAttendanceDays !== undefined) {
    manual.missingAttendanceDays = numberOrNull(value.missingAttendanceDays, 'missingAttendanceDays', 0, 366, true)
  }
  if (value.amounts !== undefined) {
    if (!isRecord(value.amounts)) throw new TravelAuditApiError(400, 'invalid-amounts')
    const amounts: Partial<TravelClaimAmounts> = {}
    for (const [key, raw] of Object.entries(value.amounts)) {
      if (!AMOUNT_KEYS.includes(key as typeof AMOUNT_KEYS[number])) throw new TravelAuditApiError(400, 'invalid-amounts')
      amounts[key as keyof TravelClaimAmounts] = numberOrNull(raw, key, 0, 1_000_000_000)
    }
    manual.amounts = amounts
  }
  return manual
}

function parseCategory(value: unknown): TravelInvoiceCategory {
  if (value !== 'accommodation' && value !== 'toll' && value !== 'transport' && value !== 'parking' && value !== 'other') {
    throw new TravelAuditApiError(400, 'invalid-category')
  }
  return value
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
  return Buffer.concat(chunks, total)
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const bytes = await readBody(req, MAX_JSON_BYTES)
  if (bytes === null) throw new TravelAuditApiError(413, 'too-large')
  if (bytes.byteLength === 0) return {}
  try { return JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown } catch (_invalidJson) {
    throw new TravelAuditApiError(400, 'invalid-json')
  }
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('allow', allow)
  sendJson(res, 405, { ok: false, code: 'method-not-allowed' })
}

function fileResponse(res: ServerResponse, bytes: Buffer, fileName: string, contentType: string): void {
  res.statusCode = 200
  res.setHeader('content-type', contentType)
  res.setHeader('content-length', String(bytes.byteLength))
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`)
  res.end(bytes)
}

/**
 * Handle one request below the travel audit prefix. Authentication and owner checks belong to the caller.
 * @param req - Node request.
 * @param res - Node response.
 * @param store - durable travel audit store.
 * @param connectors - configured DingTalk and XiaoBu connector service.
 * @param batch - approval-queue batch service.
 * @param workspace - selected workspace directory, attachment mirror, and summary writer.
 * @param logger - host logger for unexpected failures.
 * @returns completion after the response has been written.
 */
export async function handleTravelAuditApi(
  req: IncomingMessage, res: ServerResponse, store: TravelAuditStore,
  connectors: TravelConnectorService, batch: TravelBatchService, workspace: TravelWorkspaceService, logger: Logger,
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const suffix = url.pathname.startsWith(TRAVEL_AUDIT_API_PREFIX) ? url.pathname.slice(TRAVEL_AUDIT_API_PREFIX.length) : ''
    const segments = suffix.split('/').filter(Boolean)
    const method = req.method ?? 'GET'

    if (segments[0] === 'batch' && segments.length === 2 && segments[1] === 'status') {
      if (method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      sendJson(res, 200, { ok: true, state: batch.getState() })
      return
    }

    if (segments[0] === 'batch' && segments.length === 2 && segments[1] === 'run') {
      if (method !== 'POST') { methodNotAllowed(res, 'POST'); return }
      const body = await readJson(req)
      const trigger = isRecord(body) && body.trigger === 'auto' ? 'auto' : 'manual'
      const connectorId = isRecord(body) && typeof body.connectorId === 'string' && body.connectorId.trim() !== ''
        ? body.connectorId.trim() : null
      if (connectorId !== null && !connectors.status().dingtalk.some(item => item.id === connectorId)) {
        throw new TravelAuditApiError(400, 'invalid-connector')
      }
      sendJson(res, 202, { ok: true, state: batch.start(trigger, connectorId) })
      return
    }

    if (segments[0] === 'connectors' && segments.length === 1) {
      if (method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      sendJson(res, 200, { ok: true, ...connectors.status() })
      return
    }

    if (segments[0] === 'connectors' && segments[1] === 'dingtalk' && segments.length === 2) {
      if (method !== 'PUT') { methodNotAllowed(res, 'PUT'); return }
      const saved = connectors.saveDingTalkConnector(parseDingTalkConnectorInput(await readJson(req)))
      sendJson(res, 200, { ok: true, ...saved })
      return
    }

    if (segments[0] === 'connectors' && segments[1] === 'dingtalk' && segments.length === 3 && method === 'DELETE') {
      const removed = connectors.removeDingTalkConnector(segments[2] ?? '')
      sendJson(res, 200, { ok: true, ...removed })
      return
    }

    if (segments[0] === 'workspace' && segments.length === 1) {
      if (method === 'GET') { sendJson(res, 200, { ok: true, workspace: workspace.getStatus() }); return }
      if (method === 'PUT') {
        const body = await readJson(req)
        if (!isRecord(body) || typeof body.directory !== 'string') throw new TravelAuditApiError(400, 'invalid-workspace-directory')
        sendJson(res, 200, { ok: true, workspace: workspace.setDirectory(body.directory) })
        return
      }
      methodNotAllowed(res, 'GET, PUT'); return
    }

    if (segments[0] === 'workspace' && segments[1] === 'open' && segments.length === 2) {
      if (method !== 'POST') { methodNotAllowed(res, 'POST'); return }
      const body = await readJson(req)
      if (!isRecord(body)) throw new TravelAuditApiError(400, 'invalid-workspace-file')
      const caseId = textField(body.caseId, 'caseId', 100)
      const fileId = textField(body.fileId, 'fileId', 100)
      if (caseId === '' || fileId === '') throw new TravelAuditApiError(400, 'invalid-workspace-file')
      await workspace.openWorkspaceFile(caseId, fileId)
      sendJson(res, 200, { ok: true, opened: true })
      return
    }

    if (segments[0] === 'workspace' && segments[1] === 'summary' && segments.length === 2) {
      if (method === 'POST') {
        await workspace.openSummary()
        sendJson(res, 200, { ok: true, opened: true })
        return
      }
      if (method !== 'GET') { methodNotAllowed(res, 'GET, POST'); return }
      const summary = workspace.readSummary()
      if (summary === undefined) throw new TravelWorkspaceError('workspace-file-missing')
      fileResponse(res, summary.bytes, summary.fileName, summary.contentType)
      return
    }

    if (segments[0] === 'workspace' && segments[1] === 'file' && segments.length === 2) {
      if (method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const caseId = url.searchParams.get('caseId') ?? ''
      const fileId = url.searchParams.get('fileId') ?? ''
      if (caseId === '' || fileId === '') throw new TravelAuditApiError(400, 'invalid-workspace-file')
      const file = workspace.readWorkspaceFile(caseId, fileId)
      if (file === undefined) throw new TravelWorkspaceError('workspace-file-missing')
      fileResponse(res, file.bytes, file.fileName, file.contentType)
      return
    }

    if (segments[0] === 'connectors' && segments[1] === 'dingtalk' && segments[2] === 'approvals' && segments.length === 3) {
      if (method !== 'GET') { methodNotAllowed(res, 'GET'); return }
      const rawDays = url.searchParams.get('days')
      const days = rawDays === null ? 30 : Number(rawDays)
      if (!Number.isInteger(days) || days < 1 || days > 120) throw new TravelAuditApiError(400, 'invalid-days')
      const approvals = await connectors.listDingTalkApprovals(days)
      sendJson(res, 200, { ok: true, days, approvals })
      return
    }

    if (segments[0] === 'connectors' && segments[1] === 'dingtalk' && segments[3] === 'approvals'
      && segments[5] === 'import' && segments.length === 6) {
      if (method !== 'POST') { methodNotAllowed(res, 'POST'); return }
      const imported = await connectors.importDingTalkApproval(segments[2] ?? '', segments[4] ?? '')
      let result = imported
      if (workspace.getStatus().directory !== null) {
        try {
          result = { ...imported, detail: workspace.exportCase(imported.detail).detail }
        } catch (error) {
          logger.warn('ui-travel-audit: manual approval export to workspace failed', error)
        }
      }
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (segments[0] === 'standard' && segments.length === 1) {
      if (method === 'GET') { sendJson(res, 200, { ok: true, standard: store.getStandard() }); return }
      if (method === 'POST') {
        const name = url.searchParams.get('name')?.trim() ?? ''
        if (name === '' || name.length > 260) throw new TravelAuditApiError(400, 'invalid-fileName')
        const bytes = await readBody(req, TRAVEL_AUDIT_MAX_FILE_BYTES)
        if (bytes === null) throw new TravelAuditApiError(413, 'too-large')
        if (bytes.byteLength === 0) throw new TravelAuditApiError(400, 'empty-file')
        const standard = await store.setStandard(name, bytes)
        sendJson(res, 200, { ok: true, standard })
        return
      }
      methodNotAllowed(res, 'GET, POST'); return
    }

    if (segments[0] === 'runs' && segments.length === 2 && method === 'GET') {
      const run = store.getRun(segments[1] ?? '')
      if (run === undefined) throw new TravelAuditApiError(404, 'not-found')
      sendJson(res, 200, { ok: true, run })
      return
    }

    if (segments[0] !== 'cases') throw new TravelAuditApiError(404, 'not-found')
    if (segments.length === 1) {
      if (method === 'GET') { sendJson(res, 200, { ok: true, cases: store.listCases() }); return }
      if (method === 'POST') {
        const body = await readJson(req)
        if (!isRecord(body)) throw new TravelAuditApiError(400, 'invalid-case')
        const name = body.name === undefined ? undefined : textField(body.name, 'name', 200)
        const applicant = body.applicant === undefined ? undefined : textField(body.applicant, 'applicant', 80)
        const created = store.createCase({
          ...(name === undefined ? {} : { name }), ...(applicant === undefined ? {} : { applicant }),
        })
        sendJson(res, 200, { ok: true, detail: created })
        return
      }
      methodNotAllowed(res, 'GET, POST'); return
    }

    const caseId = segments[1] ?? ''
    const detail = (): ReturnType<TravelAuditStore['getCase']> => {
      const found = store.getCase(caseId)
      if (found === undefined) throw new TravelAuditApiError(404, 'not-found')
      return found
    }

    if (segments[2] === 'attendance' && segments[3] === 'sync' && segments.length === 4) {
      if (method !== 'POST') { methodNotAllowed(res, 'POST'); return }
      detail()
      const result = await connectors.syncAttendance(caseId)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (segments.length === 2) {
      if (method === 'GET') { sendJson(res, 200, { ok: true, detail: detail() }); return }
      if (method === 'PATCH') {
        const body = await readJson(req)
        if (!isRecord(body)) throw new TravelAuditApiError(400, 'invalid-case')
        const patch: { name?: string; manual?: TravelManualFacts | null } = {}
        if (body.name !== undefined) patch.name = textField(body.name, 'name', 200)
        if (body.manual === null) patch.manual = null
        else if (body.manual !== undefined) patch.manual = parseManualFacts(body.manual)
        const next = store.patchCase(caseId, patch)
        sendJson(res, 200, { ok: true, detail: next })
        return
      }
      if (method === 'DELETE') { store.deleteCase(caseId); sendJson(res, 200, { ok: true }); return }
      methodNotAllowed(res, 'GET, PATCH, DELETE'); return
    }

    if (segments[2] === 'files' && segments.length === 3 && method === 'POST') {
      const name = url.searchParams.get('name')?.trim() ?? ''
      const relativePath = url.searchParams.get('path')?.trim() || name
      if (name === '' || name.length > 260) throw new TravelAuditApiError(400, 'invalid-fileName')
      if (relativePath.length > 500) throw new TravelAuditApiError(400, 'invalid-filePath')
      const bytes = await readBody(req, TRAVEL_AUDIT_MAX_FILE_BYTES)
      if (bytes === null) throw new TravelAuditApiError(413, 'too-large')
      if (bytes.byteLength === 0) throw new TravelAuditApiError(400, 'empty-file')
      const result = await store.addFile(caseId, { name, relativePath, bytes })
      sendJson(res, 200, { ok: true, detail: result.detail, added: result.added })
      return
    }

    if (segments[2] === 'files' && segments.length === 5 && segments[4] === 'raw' && method === 'GET') {
      const file = store.getFileBytes(caseId, segments[3] ?? '')
      if (file === undefined) throw new TravelAuditApiError(404, 'not-found')
      fileResponse(res, file.bytes, file.fileName, file.contentType)
      return
    }

    if (segments[2] === 'invoices' && segments.length === 3 && method === 'POST') {
      const body = await readJson(req)
      if (!isRecord(body)) throw new TravelAuditApiError(400, 'invalid-invoice')
      const fileId = textField(body.fileId, 'fileId', 100)
      const category = parseCategory(body.category)
      const total = numberOf(body.total, 'total', 0, 1_000_000_000)
      const invoiceNo = body.invoiceNo === undefined ? undefined : textField(body.invoiceNo, 'invoiceNo', 60)
      const invoiceDate = body.invoiceDate === undefined ? undefined : parseDateField(body.invoiceDate, 'invoiceDate')
      const next = store.addManualInvoice(caseId, {
        fileId, category, total,
        ...(invoiceNo === undefined || invoiceNo === '' ? {} : { invoiceNo }),
        ...(invoiceDate === undefined || invoiceDate === '' ? {} : { invoiceDate }),
      })
      sendJson(res, 200, { ok: true, detail: next })
      return
    }

    if (segments[2] === 'import-directory' && segments.length === 3 && method === 'POST') {
      const body = await readJson(req)
      if (!isRecord(body)) throw new TravelAuditApiError(400, 'invalid-directory')
      const directory = textField(body.path, 'path', 2000)
      if (directory === '' || !isAbsolute(directory)) throw new TravelAuditApiError(400, 'invalid-path')
      const result = await store.importDirectory(caseId, directory)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (segments[2] === 'audit' && segments.length === 3 && method === 'POST') {
      await store.reextractCase(caseId)
      const run = store.runAudit(caseId)
      sendJson(res, 200, { ok: true, run, detail: detail() })
      return
    }

    if (segments[2] === 'runs' && segments.length === 3 && method === 'GET') {
      detail()
      sendJson(res, 200, { ok: true, runs: store.listRuns(caseId) })
      return
    }

    throw new TravelAuditApiError(404, 'not-found')
  } catch (error) {
    if (error instanceof TravelAuditApiError) { sendJson(res, error.status, { ok: false, code: error.code }); return }
    if (error instanceof TravelAuditNotFound) { sendJson(res, 404, { ok: false, code: 'not-found' }); return }
    if (error instanceof TravelAuditError) {
      const status = error.code === 'file-too-large' || error.code === 'directory-too-large' ? 413
        : error.code === 'standard-unreadable' ? 422
          : error.code === 'unsupported-file' ? 415 : 400
      sendJson(res, status, { ok: false, code: error.code }); return
    }
    if (error instanceof TravelExtractError) { sendJson(res, 422, { ok: false, code: error.code }); return }
    if (error instanceof TravelConnectorError) {
      const status = error.code === 'connector-config-invalid' ? 500
        : error.code === 'connector-not-found' || error.code === 'connector-approval-invalid' ? 400 : 502
      sendJson(res, status, { ok: false, code: error.code }); return
    }
    if (error instanceof TravelWorkspaceError) {
      const status = error.code === 'workspace-file-missing' ? 404
        : error.code === 'workspace-not-writable' || error.code === 'invalid-workspace-directory' ? 400 : 500
      sendJson(res, status, { ok: false, code: error.code }); return
    }
    logger.warn('ui-travel-audit: API request failed', error)
    sendJson(res, 500, { ok: false, code: 'internal-error' })
  }
}
