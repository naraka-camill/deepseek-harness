/** Browser client for the owner-only travel audit workbench API. */
import type {
  TravelAuditRun, TravelCaseDetail, TravelCaseSummary, TravelInvoiceCategory, TravelManualFacts,
  TravelStandardSnapshot,
} from '../domain.ts'
import {
  TRAVEL_AUDIT_API_PREFIX, type TravelAttendanceSummaryView, type TravelBatchState, type TravelConnectorStatusView,
  type TravelDingTalkApprovalView, type TravelDingTalkConnectorInput, type TravelDingTalkImportView,
  type TravelWorkspaceStatusView,
} from '../shared.ts'

/** API failure with the Host's stable machine code. */
export class TravelAuditApiError extends Error {
  /** @param code - stable failure code from the route or a transport outcome. */
  constructor(readonly code: string) {
    super(code)
    this.name = 'TravelAuditApiError'
  }
}

interface FileUploadCarrier {
  fetch(path: string, init: RequestInit): Promise<Response>
}

function relative(path: string): string {
  return `${TRAVEL_AUDIT_API_PREFIX.slice(1)}${path}`
}

async function request(path: string, init: RequestInit): Promise<unknown> {
  let response: Response
  try {
    const carrier = (globalThis as { __DSH_FILE_UPLOAD__?: FileUploadCarrier }).__DSH_FILE_UPLOAD__
    response = carrier !== undefined
      ? await carrier.fetch(relative(path), init)
      : await fetch(new URL(relative(path), document.baseURI).href, init)
  } catch {
    throw new TravelAuditApiError('network')
  }
  let payload: unknown = null
  try { payload = await response.json() } catch (_invalidJson) {
    // A non-JSON error is reported through the HTTP fallback code below.
  }
  if (!response.ok) {
    const code = typeof payload === 'object' && payload !== null && 'code' in payload && typeof payload.code === 'string'
      ? payload.code : `http-${String(response.status)}`
    throw new TravelAuditApiError(code)
  }
  if (typeof payload !== 'object' || payload === null || !('ok' in payload) || payload.ok !== true) {
    throw new TravelAuditApiError('invalid-response')
  }
  return payload
}

function detailOf(payload: unknown): TravelCaseDetail {
  if (typeof payload !== 'object' || payload === null || !('detail' in payload)) throw new TravelAuditApiError('invalid-response')
  return payload.detail as TravelCaseDetail
}

function jsonInit(method: string, body: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'include' }
}

/** List persisted audit cases, newest first.
 * @returns case summaries.
 */
export async function listTravelCases(): Promise<TravelCaseSummary[]> {
  const payload = await request('/cases', { credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('cases' in payload) || !Array.isArray(payload.cases)) {
    throw new TravelAuditApiError('invalid-response')
  }
  return payload.cases as TravelCaseSummary[]
}

/** Read one saved case with effective facts and matched standard row.
 * @param id - case id.
 * @returns case detail.
 */
export async function getTravelCase(id: string): Promise<TravelCaseDetail> {
  return detailOf(await request(`/cases/${encodeURIComponent(id)}`, { credentials: 'include' }))
}

/** Create a new empty audit case.
 * @param input - optional name and applicant.
 * @returns the created case detail.
 */
export async function createTravelCase(input: { name?: string; applicant?: string }): Promise<TravelCaseDetail> {
  return detailOf(await request('/cases', jsonInit('POST', input)))
}

/** Update case name or manual audit overrides.
 * @param id - case id.
 * @param patch - fields to patch; manual: null restores parsed facts.
 * @returns refreshed detail.
 */
export async function patchTravelCase(
  id: string, patch: { name?: string; manual?: TravelManualFacts | null },
): Promise<TravelCaseDetail> {
  return detailOf(await request(`/cases/${encodeURIComponent(id)}`, jsonInit('PATCH', patch)))
}

/** Delete one case and its runs.
 * @param id - case id.
 */
export async function deleteTravelCase(id: string): Promise<void> {
  await request(`/cases/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'include' })
}

/** Read the shared standards snapshot.
 * @returns standards snapshot or null.
 */
export async function getTravelStandard(): Promise<TravelStandardSnapshot | null> {
  const payload = await request('/standard', { credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('standard' in payload)) throw new TravelAuditApiError('invalid-response')
  return (payload.standard ?? null) as TravelStandardSnapshot | null
}

/** Upload and replace the shared reimbursement standards workbook.
 * @param fileName - original workbook name.
 * @param bytes - XLSX contents.
 * @returns persisted standards snapshot.
 */
export async function uploadTravelStandard(fileName: string, bytes: Uint8Array): Promise<TravelStandardSnapshot> {
  const body = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(body).set(bytes)
  const payload = await request(
    `/standard?name=${encodeURIComponent(fileName)}`,
    { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body, credentials: 'include' },
  )
  if (typeof payload !== 'object' || payload === null || !('standard' in payload) || payload.standard === null) {
    throw new TravelAuditApiError('invalid-response')
  }
  return payload.standard as TravelStandardSnapshot
}

/** Upload one source file and run deterministic extraction.
 * @param id - case id.
 * @param name - original file name.
 * @param relativePath - path relative to an uploaded folder or imported directory.
 * @param bytes - raw file contents.
 * @returns refreshed detail and whether the content was newly added.
 */
export async function uploadTravelFile(
  id: string, name: string, relativePath: string, bytes: Uint8Array,
): Promise<{ detail: TravelCaseDetail; added: boolean }> {
  const body = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(body).set(bytes)
  const payload = await request(
    `/cases/${encodeURIComponent(id)}/files?name=${encodeURIComponent(name)}&path=${encodeURIComponent(relativePath)}`,
    { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body, credentials: 'include' },
  )
  const added = typeof payload === 'object' && payload !== null && 'added' in payload && payload.added === true
  return { detail: detailOf(payload), added }
}

/** Import an extracted local folder through the Host filesystem.
 * @param id - case id.
 * @param path - absolute local directory path.
 * @returns refreshed detail and import counts.
 */
export async function importTravelDirectory(
  id: string, path: string,
): Promise<{ detail: TravelCaseDetail; imported: number; skipped: number; skippedNames: string[] }> {
  const payload = await request(`/cases/${encodeURIComponent(id)}/import-directory`, jsonInit('POST', { path }))
  const record = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {}
  const imported = typeof record.imported === 'number' ? record.imported : 0
  const skipped = typeof record.skipped === 'number' ? record.skipped : 0
  const names = Array.isArray(record.skippedNames) ? record.skippedNames.filter((name): name is string => typeof name === 'string') : []
  return { detail: detailOf(payload), imported, skipped, skippedNames: names }
}

/** Add a manually transcribed invoice amount for a source file.
 * @param id - case id.
 * @param input - source file, category, amount, and optional number/date.
 * @returns refreshed detail.
 */
export async function addTravelInvoice(id: string, input: {
  fileId: string
  category: TravelInvoiceCategory
  total: number
  invoiceNo?: string
  invoiceDate?: string
}): Promise<TravelCaseDetail> {
  return detailOf(await request(`/cases/${encodeURIComponent(id)}/invoices`, jsonInit('POST', input)))
}

/** Run the fixed deterministic audit pipeline for one case.
 * @param id - case id.
 * @returns the immutable run and refreshed case detail.
 */
export async function runTravelAudit(id: string): Promise<{ run: TravelAuditRun; detail: TravelCaseDetail }> {
  const payload = await request(`/cases/${encodeURIComponent(id)}/audit`, { method: 'POST', credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('run' in payload) || typeof payload.run !== 'object' || payload.run === null) {
    throw new TravelAuditApiError('invalid-response')
  }
  return { run: payload.run as TravelAuditRun, detail: detailOf(payload) }
}

/** List persisted runs for a case, newest first.
 * @param id - case id.
 * @returns immutable runs.
 */
export async function listTravelRuns(id: string): Promise<TravelAuditRun[]> {
  const payload = await request(`/cases/${encodeURIComponent(id)}/runs`, { credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('runs' in payload) || !Array.isArray(payload.runs)) {
    throw new TravelAuditApiError('invalid-response')
  }
  return payload.runs as TravelAuditRun[]
}

/** Root-relative URL of one source file's original bytes.
 * @param caseId - case id.
 * @param fileId - file id.
 * @returns API path for opening the original attachment.
 */
export function travelFileRawPath(caseId: string, fileId: string): string {
  return `${TRAVEL_AUDIT_API_PREFIX}/cases/${encodeURIComponent(caseId)}/files/${encodeURIComponent(fileId)}/raw`
}

/** Root-relative URL of the actual copy in the selected workspace.
 * @param caseId - case id.
 * @param fileId - file id.
 * @returns API path for opening the mirrored original attachment.
 */
export function travelWorkspaceFileUrl(caseId: string, fileId: string): string {
  return `${TRAVEL_AUDIT_API_PREFIX}/workspace/file?caseId=${encodeURIComponent(caseId)}&fileId=${encodeURIComponent(fileId)}`
}

/** Ask the Host to open a mirrored original in the local default viewer.
 * @param caseId - owning case id.
 * @param fileId - file id.
 * @returns after the Host handed the file to the OS viewer.
 */
export async function openTravelWorkspaceFile(caseId: string, fileId: string): Promise<void> {
  await request('/workspace/open', jsonInit('POST', { caseId, fileId }))
}

/** Ask the Host to open the latest workspace summary workbook in the local default viewer.
 * @returns after the Host handed the workbook to the OS viewer.
 */
export async function openTravelWorkspaceSummary(): Promise<void> {
  await request('/workspace/summary', jsonInit('POST', {}))
}

/** Root-relative URL of the latest workspace audit summary workbook.
 * @returns API path for opening or downloading the Excel summary.
 */
export function travelWorkspaceSummaryUrl(): string {
  return `${TRAVEL_AUDIT_API_PREFIX}/workspace/summary`
}

/** Read the selected audit workspace and latest summary metadata.
 * @returns selected directory and summary status.
 */
export async function getTravelWorkspaceStatus(): Promise<TravelWorkspaceStatusView> {
  const payload = await request('/workspace', { credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('workspace' in payload) || typeof payload.workspace !== 'object' || payload.workspace === null) {
    throw new TravelAuditApiError('invalid-response')
  }
  return payload.workspace as TravelWorkspaceStatusView
}

/** Select the directory for classified attachment copies and Excel summaries.
 * @param directory - absolute directory chosen by the user.
 * @returns refreshed workspace metadata.
 */
export async function setTravelWorkspaceDirectory(directory: string): Promise<TravelWorkspaceStatusView> {
  const payload = await request('/workspace', jsonInit('PUT', { directory }))
  if (typeof payload !== 'object' || payload === null || !('workspace' in payload) || typeof payload.workspace !== 'object' || payload.workspace === null) {
    throw new TravelAuditApiError('invalid-response')
  }
  return payload.workspace as TravelWorkspaceStatusView
}

function connectorStatus(payload: unknown): TravelConnectorStatusView {
  if (typeof payload !== 'object' || payload === null || !('dingtalk' in payload) || !Array.isArray(payload.dingtalk)) {
    throw new TravelAuditApiError('invalid-response')
  }
  const xiaobu = 'xiaobu' in payload && typeof payload.xiaobu === 'object' && payload.xiaobu !== null
    ? payload.xiaobu as { label: string } : null
  return { dingtalk: payload.dingtalk as TravelConnectorStatusView['dingtalk'], xiaobu }
}

/** Read configured connector labels and editable non-secret fields without credentials.
 * @returns DingTalk companies and the XiaoBu attendance connector when configured.
 */
export async function getTravelConnectorStatus(): Promise<TravelConnectorStatusView> {
  return connectorStatus(await request('/connectors', { credentials: 'include' }))
}

/** Add or update one DingTalk company without echoing its stored client secret.
 * @param input - connector fields; keep clientSecret empty to retain an already saved secret while editing.
 * @returns refreshed connector settings.
 */
export async function saveTravelDingTalkConnector(input: TravelDingTalkConnectorInput): Promise<TravelConnectorStatusView> {
  return connectorStatus(await request('/connectors/dingtalk', jsonInit('PUT', input)))
}

/** Remove a configured DingTalk company while retaining its previously imported cases.
 * @param connectorId - configured connector id.
 * @returns refreshed connector settings.
 */
export async function removeTravelDingTalkConnector(connectorId: string): Promise<TravelConnectorStatusView> {
  return connectorStatus(await request(`/connectors/dingtalk/${encodeURIComponent(connectorId)}`, {
    method: 'DELETE', credentials: 'include',
  }))
}

/** List recent DingTalk approvals offered by the configured connectors.
 * @param days - lookback window in days.
 * @returns normalized approval summaries, newest first.
 */
export async function listTravelDingTalkApprovals(days = 30): Promise<TravelDingTalkApprovalView[]> {
  const payload = await request(`/connectors/dingtalk/approvals?days=${encodeURIComponent(String(days))}`, { credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('approvals' in payload) || !Array.isArray(payload.approvals)) {
    throw new TravelAuditApiError('invalid-response')
  }
  return payload.approvals as TravelDingTalkApprovalView[]
}

/** Import one DingTalk approval as a new audit case and download its attachments.
 * @param connectorId - DingTalk connector id from the status response.
 * @param instanceId - DingTalk process instance id.
 * @returns imported case detail and file counters.
 */
export async function importTravelDingTalkApproval(connectorId: string, instanceId: string): Promise<TravelDingTalkImportView> {
  const payload = await request(
    `/connectors/dingtalk/${encodeURIComponent(connectorId)}/approvals/${encodeURIComponent(instanceId)}/import`,
    { method: 'POST', credentials: 'include' },
  )
  const record = payload as Record<string, unknown>
  return {
    created: record.created === true,
    detail: detailOf(payload),
    attachmentCount: typeof record.attachmentCount === 'number' ? record.attachmentCount : 0,
    importedFiles: typeof record.importedFiles === 'number' ? record.importedFiles : 0,
    skippedFiles: typeof record.skippedFiles === 'number' ? record.skippedFiles : 0,
    extractedArchives: typeof record.extractedArchives === 'number' ? record.extractedArchives : 0,
    warnings: Array.isArray(record.warnings) ? record.warnings.filter((item): item is string => typeof item === 'string') : [],
  }
}

/** Read XiaoBu attendance for the active case period and apply its missing-punch day count.
 * @param caseId - case id.
 * @returns refreshed detail and attendance coverage summary.
 */
export async function syncTravelAttendance(caseId: string): Promise<{ detail: TravelCaseDetail; attendance: TravelAttendanceSummaryView }> {
  const payload = await request(`/cases/${encodeURIComponent(caseId)}/attendance/sync`, { method: 'POST', credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('attendance' in payload) || typeof payload.attendance !== 'object' || payload.attendance === null) {
    throw new TravelAuditApiError('invalid-response')
  }
  return { detail: detailOf(payload), attendance: payload.attendance as TravelAttendanceSummaryView }
}

/** Read the latest automatic/manual approval queue batch, if any.
 * @returns the latest batch snapshot or null before the first run.
 */
export async function getTravelBatchState(): Promise<TravelBatchState | null> {
  const payload = await request('/batch/status', { credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('state' in payload)) throw new TravelAuditApiError('invalid-response')
  return payload.state === null ? null : payload.state as TravelBatchState
}

/** Ask the Host to start a batch over DingTalk approvals in progress.
 * @param trigger - automatic UI timer or explicit user action.
 * @param connectorId - restrict to one DingTalk connector, or null for all configured companies.
 * @returns the accepted batch snapshot.
 */
export async function startTravelBatch(trigger: 'auto' | 'manual', connectorId: string | null = null): Promise<TravelBatchState> {
  const payload = await request('/batch/run', jsonInit('POST', { trigger, connectorId }))
  if (typeof payload !== 'object' || payload === null || !('state' in payload) || typeof payload.state !== 'object' || payload.state === null) {
    throw new TravelAuditApiError('invalid-response')
  }
  return payload.state as TravelBatchState
}
