/** Browser client for the Host CAD quotation case, review, and quote API. */
import type { CadCaseDetail, CadCaseSummary, CadDoorDraft } from '../../domain.ts'
import { CAD_API_PREFIX } from '../../shared.ts'
import type { CadWorkflowOptions, CadWorkflowRun } from '../../workflow.ts'

/** API failure with the Host's stable machine code. */
export class CadQuotationApiError extends Error {
  /** @param code - stable failure code from the route or a transport outcome. */
  constructor(readonly code: string) {
    super(code)
    this.name = 'CadQuotationApiError'
  }
}

interface FileUploadCarrier {
  fetch(path: string, init: RequestInit): Promise<Response>
}

function relative(path: string): string {
  return `${CAD_API_PREFIX.slice(1)}${path}`
}

async function request(path: string, init: RequestInit): Promise<unknown> {
  let response: Response
  try {
    const carrier = (globalThis as { __DSH_FILE_UPLOAD__?: FileUploadCarrier }).__DSH_FILE_UPLOAD__
    response = carrier !== undefined
      ? await carrier.fetch(relative(path), init)
      : await fetch(new URL(relative(path), document.baseURI).href, init)
  } catch {
    throw new CadQuotationApiError('network')
  }
  let payload: unknown = null
  try { payload = await response.json() } catch (_invalidJson) {
    // A non-JSON error is reported through the HTTP fallback code below.
  }
  if (!response.ok) {
    const code = typeof payload === 'object' && payload !== null && 'code' in payload && typeof payload.code === 'string'
      ? payload.code : `http-${String(response.status)}`
    throw new CadQuotationApiError(code)
  }
  if (typeof payload !== 'object' || payload === null || !('ok' in payload) || payload.ok !== true) {
    throw new CadQuotationApiError('invalid-response')
  }
  return payload
}

function detailOf(payload: unknown): CadCaseDetail {
  if (typeof payload !== 'object' || payload === null || !('detail' in payload)) throw new CadQuotationApiError('invalid-response')
  return payload.detail as CadCaseDetail
}

function jsonInit(method: string, body: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'include' }
}

/** List persisted quotation cases, newest first.
 * @returns case summaries.
 */
export async function listCadCases(): Promise<CadCaseSummary[]> {
  const payload = await request('/cases', { credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('cases' in payload) || !Array.isArray(payload.cases)) {
    throw new CadQuotationApiError('invalid-response')
  }
  return payload.cases as CadCaseSummary[]
}

/** Read one saved case with its review lines, quote, and preview.
 * @param id - case id.
 * @returns detail including preview and quote.
 */
export async function getCadCase(id: string): Promise<CadCaseDetail> {
  return detailOf(await request(`/cases/${encodeURIComponent(id)}`, { credentials: 'include' }))
}

/** Create a new empty quotation case.
 * @param input - optional initial name and customer.
 * @returns the created case detail.
 */
export async function createCadCase(input: { name?: string; customer?: string }): Promise<CadCaseDetail> {
  return detailOf(await request('/cases', jsonInit('POST', input)))
}

/** Update a case's metadata or quote settings.
 * @param id - case id.
 * @param patch - changed metadata or quote settings.
 * @returns detail with the updated case.
 */
export async function patchCadCase(id: string, patch: unknown): Promise<CadCaseDetail> {
  return detailOf(await request(`/cases/${encodeURIComponent(id)}`, jsonInit('PATCH', patch)))
}

/** Delete a case and its stored preview.
 * @param id - case id.
 */
export async function deleteCadCase(id: string): Promise<void> {
  await request(`/cases/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'include' })
}

/**
 * Upload a drawing revision and replace the case's extracted door schedule.
 * @param id - case id.
 * @param fileName - original drawing file name.
 * @param bytes - file contents.
 * @returns detail with the refreshed preview.
 */
export async function uploadCadDrawing(id: string, fileName: string, bytes: Uint8Array): Promise<CadCaseDetail> {
  const body = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(body).set(bytes)
  const payload = await request(
    `/cases/${encodeURIComponent(id)}/drawing?fileName=${encodeURIComponent(fileName)}`,
    { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body, credentials: 'include' },
  )
  return detailOf(payload)
}

/** Add a reviewable door line.
 * @param id - case id.
 * @param draft - door fields.
 * @returns refreshed detail and the new door id.
 */
export async function addCadDoor(id: string, draft: CadDoorDraft): Promise<{ detail: CadCaseDetail; doorId: string }> {
  const payload = await request(`/cases/${encodeURIComponent(id)}/doors`, jsonInit('POST', draft))
  const doorId = typeof payload === 'object' && payload !== null && 'doorId' in payload && typeof payload.doorId === 'string'
    ? payload.doorId : null
  if (doorId === null) throw new CadQuotationApiError('invalid-response')
  return { detail: detailOf(payload), doorId }
}

/** Patch one door line's fields or review state.
 * @param id - case id.
 * @param doorId - door id.
 * @param patch - changed fields.
 * @returns refreshed detail.
 */
export async function updateCadDoor(id: string, doorId: string, patch: CadDoorDraft): Promise<CadCaseDetail> {
  return detailOf(await request(
    `/cases/${encodeURIComponent(id)}/doors/${encodeURIComponent(doorId)}`,
    jsonInit('PATCH', patch),
  ))
}

/** Delete one door line.
 * @param id - case id.
 * @param doorId - door id.
 * @returns refreshed detail.
 */
export async function deleteCadDoor(id: string, doorId: string): Promise<CadCaseDetail> {
  return detailOf(await request(`/cases/${encodeURIComponent(id)}/doors/${encodeURIComponent(doorId)}`, { method: 'DELETE', credentials: 'include' }))
}

/** Run the fixed deterministic CAD quotation workflow for one case.
 * @param id - case id.
 * @param instruction - natural-language controls such as confirmation, annotation, tax, discount, and installation.
 * @param options - optional explicit typed overrides.
 * @returns the immutable run and refreshed case detail.
 */
export async function runCadWorkflow(
  id: string, instruction: string, options?: Partial<CadWorkflowOptions>,
): Promise<{ run: CadWorkflowRun; detail: CadCaseDetail }> {
  const payload = await request(`/cases/${encodeURIComponent(id)}/workflow`, jsonInit('POST', {
    instruction, ...(options === undefined ? {} : { options }),
  }))
  if (typeof payload !== 'object' || payload === null || !('run' in payload) || typeof payload.run !== 'object' || payload.run === null) {
    throw new CadQuotationApiError('invalid-response')
  }
  return { run: payload.run as CadWorkflowRun, detail: detailOf(payload) }
}

/** List persisted workflow runs for a case, newest first.
 * @param id - case id.
 * @returns run records.
 */
export async function listCadWorkflowRuns(id: string): Promise<CadWorkflowRun[]> {
  const payload = await request(`/cases/${encodeURIComponent(id)}/workflows`, { credentials: 'include' })
  if (typeof payload !== 'object' || payload === null || !('runs' in payload) || !Array.isArray(payload.runs)) {
    throw new CadQuotationApiError('invalid-response')
  }
  return payload.runs as CadWorkflowRun[]
}

/** Root-relative download URL of a run's annotated DXF.
 * @param runId - workflow run id.
 * @returns path below the current application base.
 */
export function cadWorkflowAnnotationPath(runId: string): string {
  return `${CAD_API_PREFIX}/workflows/${encodeURIComponent(runId)}/annotation`
}
