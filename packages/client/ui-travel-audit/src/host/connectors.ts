/** Read-only DingTalk approval and XiaoBu attendance connectors with a local credential file. */
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { promisify } from 'node:util'
import type { TravelCaseDetail, TravelManualFacts } from '../domain.ts'
import {
  TRAVEL_AUDIT_FILE_EXTENSIONS, TRAVEL_AUDIT_MAX_FILE_BYTES,
  type TravelAttendanceSummaryView, type TravelConnectorStatusView, type TravelDingTalkApprovalView,
  type TravelDingTalkConnectorInput, type TravelDingTalkImportOptions, type TravelDingTalkImportView,
} from '../shared.ts'
import { TravelAuditNotFound, type TravelAuditStore } from './store.ts'

const execFileAsync = promisify(execFile)
const DINGTALK_OAUTH = 'https://oapi.dingtalk.com/gettoken'
const DINGTALK_API = 'https://api.dingtalk.com'
const DINGTALK_APPROVALS = `${DINGTALK_API}/v1.0/workflow/processes/instanceIds/query`
const DINGTALK_INSTANCE = `${DINGTALK_API}/v1.0/workflow/processInstances`
const DINGTALK_DOWNLOAD_URI = `${DINGTALK_API}/v1.0/workflow/processInstances/spaces/files/urls/download`
const DINGTALK_DETAIL_LINK = 'https://applink.dingtalk.com/approval/detail'
const XIAOBU_ENDPOINTS = {
  valid: '/waiqin/openapi/attendance/recordList',
  missing: '/waiqin/openapi/attendance/noclickList',
  leave: '/wq/openapi/approve/leave/index',
  travel: '/wq/openapi/approve/travel/index',
} as const
const MAX_LIST_RANGE_DAYS = 120
const DEFAULT_LIST_DAYS = 30
const MAX_LIST_IDS = 20
const DETAIL_CONCURRENCY = 4
const MAX_FILE_NAME = 260
const SUPPORTED_EXTENSIONS = new Set<string>(TRAVEL_AUDIT_FILE_EXTENSIONS)
const ARCHIVE_EXTENSIONS = new Set(['.rar', '.zip', '.7z'])
const MAX_ARCHIVE_DEPTH = 3

/** Error codes for connector discovery, remote API failures, and import problems. */
export type TravelConnectorErrorCode =
  | 'connectors-not-configured'
  | 'connector-not-found'
  | 'connector-config-invalid'
  | 'connector-request-failed'
  | 'connector-response-invalid'
  | 'connector-approval-invalid'
  | 'connector-archive-unreadable'

/** Typed connector failure surfaced through the workbench API. */
export class TravelConnectorError extends Error {
  /** @param code - stable machine code. @param detail - actionable non-secret context. @param options - error options. */
  constructor(readonly code: TravelConnectorErrorCode, detail?: string, options?: ErrorOptions) {
    super(detail === undefined || detail === '' ? code : `${code}: ${detail}`, options)
    this.name = 'TravelConnectorError'
  }
}

interface TravelDingTalkConnectorConfig {
  readonly id: string
  readonly label: string
  readonly clientId: string
  readonly clientSecret: string
  readonly processCode: string
  readonly corpId: string
}

interface TravelXiaoBuConnectorConfig {
  readonly label: string
  readonly appId: string
  readonly appSecretKey: string
  readonly apiBase: string
}

interface TravelConnectorConfig {
  readonly version: 1
  readonly dingtalk: readonly TravelDingTalkConnectorConfig[]
  readonly xiaobu: TravelXiaoBuConnectorConfig | null
}

interface DingTalkAttachment {
  readonly fileId: string
  readonly fileName: string
}

interface ApprovalFields {
  readonly applicant: string
  readonly department: string
  readonly purpose: string
  readonly periodStart: string
  readonly periodEnd: string
  readonly claimedTotal: number | null
  readonly attachments: readonly DingTalkAttachment[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function numberText(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string') return null
  const parsed = Number(value.trim().replace(/[,\s，]/gu, ''))
  return Number.isFinite(parsed) ? parsed : null
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false
  const date = new Date(value + 'T00:00:00Z')
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function dateText(value: unknown): string {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 19000101 && value <= 29991231) {
    const text = String(value)
    return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`
  }
  if (typeof value !== 'string') return ''
  const match = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/u.exec(value)
  if (match === null) return ''
  const normalized = `${match[1] ?? ''}-${(match[2] ?? '').padStart(2, '0')}-${(match[3] ?? '').padStart(2, '0')}`
  return validDate(normalized) ? normalized : ''
}

function nightsBetween(start: string, end: string): number | null {
  if (!validDate(start) || !validDate(end)) return null
  const days = Math.round((Date.parse(end + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) / 86_400_000)
  return days >= 0 ? days : null
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (trimmed === '' || (trimmed[0] !== '{' && trimmed[0] !== '[')) return undefined
  try { return JSON.parse(trimmed) as unknown } catch (_invalidJson) { return undefined }
}

/** Collect file attachments from DingTalk form values, extValue payloads, and attachment arrays. */
function collectAttachments(detail: Record<string, unknown>): DingTalkAttachment[] {
  const found = new Map<string, DingTalkAttachment>()
  const visit = (value: unknown, depth: number): void => {
    if (depth > 12 || value === null || value === undefined) return
    if (typeof value === 'string') {
      const parsed = parseJson(value)
      if (parsed !== undefined) visit(parsed, depth + 1)
      return
    }
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return }
    if (!isRecord(value)) return
    const fileId = textOf(value.fileId ?? value.file_id)
    if (fileId !== '') {
      const rawName = textOf(value.fileName ?? value.file_name) || `${fileId}.bin`
      const fileName = basename(rawName.replaceAll('\\', '/')).slice(0, MAX_FILE_NAME) || `${fileId}.bin`
      if (!found.has(fileId)) found.set(fileId, { fileId, fileName })
    }
    for (const child of Object.values(value)) visit(child, depth + 1)
  }
  const forms = detail.formComponentValues
  if (Array.isArray(forms)) {
    for (const form of forms) {
      if (!isRecord(form)) continue
      visit(form.value, 0)
      visit(form.extValue, 0)
    }
  }
  visit(detail.attachments, 0)
  return [...found.values()]
}

function fieldLabel(field: Record<string, unknown>): string {
  if (Array.isArray(field.label)) return field.label.map(textOf).join(' ')
  return textOf(field.label)
}

function collectDates(value: unknown, sink: Set<string>, depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return
  if (typeof value === 'string' || typeof value === 'number') {
    const date = dateText(value)
    if (date !== '') sink.add(date)
    return
  }
  if (Array.isArray(value)) { for (const item of value) collectDates(item, sink, depth + 1); return }
  if (isRecord(value)) { for (const child of Object.values(value)) collectDates(child, sink, depth + 1) }
}

function parseApprovalFields(detail: Record<string, unknown>): ApprovalFields {
  const forms = Array.isArray(detail.formComponentValues) ? detail.formComponentValues.filter(isRecord) : []
  const valueByLabel = new Map<string, unknown>()
  for (const form of forms) {
    const name = textOf(form.name)
    if (name !== '' && !valueByLabel.has(name)) valueByLabel.set(name, form.value)
  }
  const dates = new Set<string>()
  const amounts: number[] = []
  const statAmounts: number[] = []
  for (const form of forms) {
    if (form.componentType !== 'TableField') continue
    for (const parsed of [parseJson(form.value)]) {
      if (!Array.isArray(parsed)) continue
      for (const row of parsed) {
        if (!isRecord(row) || !Array.isArray(row.rowValue)) continue
        for (const field of row.rowValue) {
          if (!isRecord(field)) continue
          const label = fieldLabel(field)
          if (label.includes('时间') || label.includes('日期')) collectDates(field.value, dates)
          const amount = numberText(field.value)
          if (amount !== null && (label.includes('元') || label.includes('金额') || label.includes('补助') || label.includes('费'))) amounts.push(amount)
        }
      }
    }
    const ext = parseJson(form.extValue)
    if (isRecord(ext) && Array.isArray(ext.statValue)) {
      for (const stat of ext.statValue) {
        if (isRecord(stat)) { const amount = numberText(stat.num); if (amount !== null) statAmounts.push(amount) }
      }
    }
  }
  const allDates = [...dates].sort()
  const claimed = statAmounts.length > 0 ? round2(statAmounts.reduce((sum, value) => sum + value, 0))
    : amounts.length > 0 ? round2(amounts.reduce((sum, value) => sum + value, 0)) : null
  return {
    applicant: textOf(valueByLabel.get('报销人')),
    department: textOf(valueByLabel.get('部门')) || textOf(detail.originatorDeptName),
    purpose: textOf(valueByLabel.get('出差事由')) || textOf(valueByLabel.get('事由')),
    periodStart: allDates[0] ?? '',
    periodEnd: allDates[allDates.length - 1] ?? '',
    claimedTotal: claimed,
    attachments: collectAttachments(detail),
  }
}

function isoTime(value: unknown): string {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/u.test(value))) {
    const date = new Date(Number(value))
    return Number.isNaN(date.getTime()) ? '' : date.toISOString()
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? value : date.toISOString()
  }
  return ''
}

function approvalLink(connector: TravelDingTalkConnectorConfig, instanceId: string): string | null {
  if (connector.corpId === '' || connector.clientId === '') return null
  const query = new URLSearchParams({
    corpId: connector.corpId, instanceId, from: connector.clientId,
  })
  return `${DINGTALK_DETAIL_LINK}?${query.toString()}`
}

function approvalView(
  connector: TravelDingTalkConnectorConfig, instanceId: string, detail: Record<string, unknown>, fields: ApprovalFields,
): TravelDingTalkApprovalView {
  return {
    connectorId: connector.id, connectorLabel: connector.label, instanceId,
    title: textOf(detail.title), applicant: fields.applicant, department: fields.department, purpose: fields.purpose,
    periodStart: fields.periodStart, periodEnd: fields.periodEnd, claimedTotal: fields.claimedTotal,
    status: (textOf(detail.status) || 'UNKNOWN').toUpperCase(), createdAt: isoTime(detail.createTime),
    link: approvalLink(connector, instanceId), attachmentCount: fields.attachments.length, importedCaseId: null,
  }
}

function parseConnectorConfig(raw: unknown): TravelConnectorConfig | null {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.dingtalk)) return null
  const dingtalk: TravelDingTalkConnectorConfig[] = []
  for (const item of raw.dingtalk) {
    if (!isRecord(item)) return null
    const strings = ['id', 'label', 'clientId', 'clientSecret', 'processCode'] as const
    for (const key of strings) {
      const value = item[key]
      if (typeof value !== 'string' || value.trim() === '') return null
    }
    const corpId = item.corpId === undefined ? '' : item.corpId
    if (typeof corpId !== 'string') return null
    dingtalk.push({
      id: item.id as string, label: item.label as string, clientId: item.clientId as string,
      clientSecret: item.clientSecret as string, processCode: item.processCode as string, corpId,
    })
  }
  const xiaobuRaw = raw.xiaobu
  let xiaobu: TravelXiaoBuConnectorConfig | null = null
  if (xiaobuRaw !== undefined && xiaobuRaw !== null) {
    if (!isRecord(xiaobuRaw)) return null
    for (const key of ['label', 'appId', 'appSecretKey', 'apiBase'] as const) {
      const value = xiaobuRaw[key]
      if (typeof value !== 'string' || value.trim() === '') return null
    }
    xiaobu = {
      label: xiaobuRaw.label as string, appId: xiaobuRaw.appId as string,
      appSecretKey: xiaobuRaw.appSecretKey as string, apiBase: xiaobuRaw.apiBase as string,
    }
  }
  return { version: 1, dingtalk, xiaobu }
}

interface ApprovalCache { readonly days: number; readonly at: number; readonly approvals: readonly TravelDingTalkApprovalView[] }

/** Own the local connector configuration, cached API reads, and import/attendance mutations. */
export class TravelConnectorService {
  private configCache: TravelConnectorConfig | null | undefined
  private importCache: Record<string, string> | undefined
  private approvalCache: ApprovalCache | null = null

  /**
   * @param root - travel audit data directory containing connectors.json and connector-imports.json.
   * @param store - shared travel audit store.
   * @param fetchImpl - fetch implementation; injected for deterministic tests.
   */
  constructor(
    private readonly root: string, private readonly store: TravelAuditStore,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private configPath(): string { return join(this.root, 'connectors.json') }
  private importPath(): string { return join(this.root, 'connector-imports.json') }

  private config(): TravelConnectorConfig | null {
    if (this.configCache !== undefined) return this.configCache
    if (!existsSync(this.configPath())) { this.configCache = null; return null }
    let raw: unknown
    try { raw = JSON.parse(readFileSync(this.configPath(), 'utf8')) as unknown } catch (_invalidConfig) {
      throw new TravelConnectorError('connector-config-invalid', 'connectors.json cannot be read')
    }
    const parsed = parseConnectorConfig(raw)
    if (parsed === null) throw new TravelConnectorError('connector-config-invalid', 'connectors.json is malformed')
    this.configCache = parsed
    return parsed
  }

  private imports(): Record<string, string> {
    if (this.importCache !== undefined) return this.importCache
    if (!existsSync(this.importPath())) { this.importCache = {}; return this.importCache }
    try {
      const raw: unknown = JSON.parse(readFileSync(this.importPath(), 'utf8'))
      this.importCache = isRecord(raw) && Object.values(raw).every(value => typeof value === 'string')
        ? raw as Record<string, string> : {}
    } catch (_invalidImportMap) { this.importCache = {} }
    return this.importCache
  }

  private writeImports(next: Record<string, string>): void {
    mkdirSync(this.root, { recursive: true })
    const temporary = `${this.importPath()}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n')
      renameSync(temporary, this.importPath())
      this.importCache = next
    } catch (error) {
      if (existsSync(temporary)) rmSync(temporary, { force: true })
      throw error
    }
  }

  private writeConfig(config: TravelConnectorConfig): void {
    mkdirSync(this.root, { recursive: true })
    const temporary = `${this.configPath()}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
      renameSync(temporary, this.configPath())
      this.configCache = config
      this.approvalCache = null
    } catch (error) {
      if (existsSync(temporary)) rmSync(temporary, { force: true })
      throw error
    }
  }

  private configForDingTalk(connectorId: string): TravelDingTalkConnectorConfig {
    const config = this.config()
    if (config === null || config.dingtalk.length === 0) throw new TravelConnectorError('connectors-not-configured', 'dingtalk')
    const connector = config.dingtalk.find(item => item.id === connectorId)
    if (connector === undefined) throw new TravelConnectorError('connector-not-found', 'dingtalk')
    return connector
  }

  private configForXiaoBu(): TravelXiaoBuConnectorConfig {
    const connector = this.config()?.xiaobu ?? null
    if (connector === null) throw new TravelConnectorError('connectors-not-configured', 'xiaobu')
    return connector
  }

  /** Non-secret connector settings available to the workbench. @returns configured connector labels and editable non-secret fields. */
  status(): TravelConnectorStatusView {
    const config = this.config()
    return {
      dingtalk: config === null ? [] : config.dingtalk.map(item => ({
        id: item.id, label: item.label, clientId: item.clientId, processCode: item.processCode,
        corpId: item.corpId, hasClientSecret: item.clientSecret !== '',
      })),
      xiaobu: config?.xiaobu === null || config?.xiaobu === undefined ? null : { label: config.xiaobu.label },
    }
  }

  /**
   * Add or update one DingTalk connector in the local connector file.
   * @param input - connector fields; leave clientSecret empty while editing to retain the stored value.
   * @returns refreshed non-secret connector settings.
   */
  saveDingTalkConnector(input: TravelDingTalkConnectorInput): TravelConnectorStatusView {
    const config = this.config() ?? { version: 1, dingtalk: [], xiaobu: null }
    const requestedId = input.id?.trim() ?? ''
    let id = requestedId
    if (id === '') {
      do { id = `dingtalk-${randomBytes(4).toString('hex')}` } while (config.dingtalk.some(item => item.id === id))
    }
    const existingIndex = config.dingtalk.findIndex(item => item.id === id)
    if (requestedId !== '' && existingIndex < 0) throw new TravelConnectorError('connector-not-found', 'dingtalk')
    const existing = existingIndex < 0 ? undefined : config.dingtalk[existingIndex]
    const label = input.label.trim()
    const clientId = input.clientId.trim()
    const clientSecret = input.clientSecret.trim() === '' ? (existing?.clientSecret ?? '') : input.clientSecret.trim()
    const processCode = input.processCode.trim()
    if (label === '' || clientId === '' || clientSecret === '' || processCode === '') {
      throw new TravelConnectorError('connector-config-invalid', 'label, clientId, clientSecret and processCode are required')
    }
    const connector: TravelDingTalkConnectorConfig = {
      id, label, clientId, clientSecret, processCode, corpId: input.corpId.trim(),
    }
    const dingtalk = existingIndex < 0
      ? [...config.dingtalk, connector]
      : config.dingtalk.map((item, index) => index === existingIndex ? connector : item)
    this.writeConfig({ version: 1, dingtalk, xiaobu: config.xiaobu })
    return this.status()
  }

  /**
   * Remove one configured DingTalk connector. Imported cases are retained.
   * @param connectorId - connector id from the status response.
   * @returns refreshed non-secret connector settings.
   */
  removeDingTalkConnector(connectorId: string): TravelConnectorStatusView {
    const config = this.config()
    if (config === null || !config.dingtalk.some(item => item.id === connectorId)) {
      throw new TravelConnectorError('connector-not-found', 'dingtalk')
    }
    this.writeConfig({ version: 1, dingtalk: config.dingtalk.filter(item => item.id !== connectorId), xiaobu: config.xiaobu })
    return this.status()
  }

  private async readRemoteJson(response: Response, action: string): Promise<Record<string, unknown>> {
    const text = await response.text()
    let payload: unknown
    try { payload = JSON.parse(text) as unknown } catch (_invalidJson) {
      throw new TravelConnectorError('connector-response-invalid', `${action}: HTTP ${response.status}`)
    }
    if (!isRecord(payload)) throw new TravelConnectorError('connector-response-invalid', `${action}: non-object JSON`)
    if (!response.ok) {
      const remoteDetail = textOf(payload.message ?? payload.errmsg)
      throw new TravelConnectorError('connector-request-failed', `${action}: ${remoteDetail.slice(0, 300) || response.status}`)
    }
    if (payload.success === false) {
      const remoteDetail = textOf(payload.message ?? payload.errmsg) || textOf(payload.code)
      throw new TravelConnectorError('connector-request-failed', `${action}: ${remoteDetail.slice(0, 300) || response.status}`)
    }
    return payload
  }

  private async dingtalkToken(connector: TravelDingTalkConnectorConfig): Promise<string> {
    const query = new URLSearchParams({ appkey: connector.clientId, appsecret: connector.clientSecret })
    let response: Response
    try { response = await this.fetchImpl(`${DINGTALK_OAUTH}?${query.toString()}`, { method: 'GET' }) } catch (error) {
      throw new TravelConnectorError('connector-request-failed', '钉钉 access token network request failed', { cause: error })
    }
    const payload = await this.readRemoteJson(response, '钉钉 access token')
    const errcode = payload.errcode
    if (errcode !== undefined && errcode !== 0 && errcode !== '0') {
      const errcodeValue = typeof errcode === 'number' ? String(errcode) : JSON.stringify(errcode).slice(0, 60)
      throw new TravelConnectorError('connector-request-failed', `钉钉 access token: errcode=${errcodeValue} ${textOf(payload.errmsg).slice(0, 200)}`)
    }
    const token = textOf(payload.access_token)
    if (token === '') throw new TravelConnectorError('connector-response-invalid', '钉钉 access token: missing access_token')
    return token
  }

  private async listApprovalIds(
    connector: TravelDingTalkConnectorConfig, token: string, days: number,
  ): Promise<string[]> {
    const endTime = Date.now()
    const startTime = endTime - days * 86_400_000
    let response: Response
    try {
      response = await this.fetchImpl(DINGTALK_APPROVALS, {
        method: 'POST', headers: { 'x-acs-dingtalk-access-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ processCode: connector.processCode, startTime, endTime, nextToken: 0, maxResults: MAX_LIST_IDS }),
      })
    } catch (error) { throw new TravelConnectorError('connector-request-failed', '钉钉审批列表网络请求失败', { cause: error }) }
    const payload = await this.readRemoteJson(response, '钉钉审批列表')
    const result = payload.result
    if (!isRecord(result) || !Array.isArray(result.list)) {
      throw new TravelConnectorError('connector-response-invalid', '钉钉审批列表: missing result.list')
    }
    return result.list.filter((item): item is string => typeof item === 'string' && item.trim() !== '').slice(0, MAX_LIST_IDS)
  }

  private async fetchApprovalDetail(
    token: string, instanceId: string,
  ): Promise<Record<string, unknown>> {
    let response: Response
    try {
      response = await this.fetchImpl(`${DINGTALK_INSTANCE}?processInstanceId=${encodeURIComponent(instanceId)}`, {
        method: 'GET', headers: { 'x-acs-dingtalk-access-token': token },
      })
    } catch (error) { throw new TravelConnectorError('connector-request-failed', '钉钉审批详情网络请求失败', { cause: error }) }
    const payload = await this.readRemoteJson(response, '钉钉审批详情')
    if (!isRecord(payload.result)) throw new TravelConnectorError('connector-response-invalid', '钉钉审批详情: missing result')
    return payload.result
  }

  private importedCaseId(connectorId: string, instanceId: string): string | null {
    const id = this.imports()[`${connectorId}:${instanceId}`]
    return id !== undefined && this.store.getCase(id) !== undefined ? id : null
  }

  /**
   * List recent DingTalk approvals with normalized travel fields.
   * @param days - lookback window, 1–120 days.
   * @returns approvals from every configured DingTalk connector, newest first.
   */
  async listDingTalkApprovals(days = DEFAULT_LIST_DAYS): Promise<TravelDingTalkApprovalView[]> {
    if (!Number.isInteger(days) || days < 1 || days > MAX_LIST_RANGE_DAYS) {
      throw new TravelConnectorError('connector-not-found', `days must be 1–${MAX_LIST_RANGE_DAYS}`)
    }
    const cached = this.approvalCache
    if (cached !== null && cached.days === days && Date.now() - cached.at < 30_000) {
      return cached.approvals.map(view => ({ ...view, importedCaseId: this.importedCaseId(view.connectorId, view.instanceId) }))
    }
    const config = this.config()
    if (config === null || config.dingtalk.length === 0) throw new TravelConnectorError('connectors-not-configured', 'dingtalk')
    const approvals: TravelDingTalkApprovalView[] = []
    for (const connector of config.dingtalk) {
      const token = await this.dingtalkToken(connector)
      const ids = await this.listApprovalIds(connector, token, days)
      const views: TravelDingTalkApprovalView[] = []
      let next = 0
      const worker = async (): Promise<void> => {
        while (next < ids.length) {
          const index = next++
          const id = ids[index] as string
          const detail = await this.fetchApprovalDetail(token, id)
          const fields = parseApprovalFields(detail)
          const view = approvalView(connector, id, detail, fields)
          views.push({ ...view, importedCaseId: this.importedCaseId(connector.id, id) })
        }
      }
      await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, ids.length) }, () => worker()))
      approvals.push(...views)
    }
    const sorted = approvals.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    this.approvalCache = { days, at: Date.now(), approvals: sorted }
    return sorted.map(view => ({ ...view }))
  }

  private async downloadAttachment(
    token: string, connector: TravelDingTalkConnectorConfig, instanceId: string, attachment: DingTalkAttachment,
  ): Promise<Uint8Array> {
    let response: Response
    try {
      response = await this.fetchImpl(DINGTALK_DOWNLOAD_URI, {
        method: 'POST', headers: { 'x-acs-dingtalk-access-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ processInstanceId: instanceId, fileId: attachment.fileId }),
      })
    } catch (error) { throw new TravelConnectorError('connector-request-failed', '钉钉附件下载地址网络请求失败', { cause: error }) }
    const payload = await this.readRemoteJson(response, '钉钉附件下载地址')
    const result = isRecord(payload.result) ? payload.result : null
    const uri = textOf(result?.downloadUri ?? result?.download_uri)
    if (uri === '') throw new TravelConnectorError('connector-response-invalid', '钉钉附件下载地址: missing downloadUri')
    let parsed: URL
    try { parsed = new URL(uri) } catch (_invalidUri) { throw new TravelConnectorError('connector-response-invalid', '钉钉附件下载地址无效') }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new TravelConnectorError('connector-response-invalid', '钉钉附件下载地址必须使用 HTTP(S)')
    }
    let download: Response
    try { download = await this.fetchImpl(parsed.href, { method: 'GET' }) } catch (error) {
      throw new TravelConnectorError('connector-request-failed', `钉钉附件下载网络请求失败: ${connector.id}`, { cause: error })
    }
    if (!download.ok) throw new TravelConnectorError('connector-request-failed', `钉钉附件下载 HTTP ${download.status}`)
    const bytes = new Uint8Array(await download.arrayBuffer())
    if (bytes.byteLength > TRAVEL_AUDIT_MAX_FILE_BYTES) throw new TravelConnectorError('connector-request-failed', `钉钉附件超过大小限制: ${attachment.fileName}`)
    return bytes
  }

  private async extractAttachmentArchive(
    caseId: string, bytes: Uint8Array, fileName: string, depth = 0,
  ): Promise<{ imported: number; skipped: number; extractedArchives: number; warnings: string[] }> {
    if (depth > MAX_ARCHIVE_DEPTH) {
      throw new TravelConnectorError('connector-archive-unreadable', `archive nesting is too deep: ${fileName}`)
    }
    const staging = mkdtempSync(join(tmpdir(), 'travel-audit-connector-'))
    const directory = join(staging, 'contents')
    mkdirSync(directory, { recursive: true })
    try {
      // Keep the downloaded archive outside the extraction directory so the recursive scan never sees itself.
      const archivePath = join(staging, `input${extname(fileName).toLowerCase()}`)
      writeFileSync(archivePath, bytes)
      const tar = process.platform === 'win32' ? 'tar.exe' : 'tar'
      const args = ['-xf', archivePath, '-C', directory]
      const options = { timeout: 120_000, maxBuffer: 1024 * 1024 }
      if (process.platform === 'win32' && extname(fileName).toLowerCase() === '.zip') {
        try {
          await execFileAsync(tar, ['--options', 'hdrcharset=UTF-8', ...args], options)
        } catch (_utf8HeaderFailed) {
          // Some ZIPs use the local code page instead of UTF-8; retry with the default header handling.
          await execFileAsync(tar, args, options)
        }
      } else {
        await execFileAsync(tar, args, options)
      }
      // macOS ZIP metadata duplicates every document and must not become audit evidence.
      rmSync(join(directory, '__MACOSX'), { recursive: true, force: true })
      const nested: string[] = []
      const walk = (current: string): void => {
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue
          const fullPath = join(current, entry.name)
          if (entry.isDirectory()) { walk(fullPath); continue }
          if (entry.isFile() && ARCHIVE_EXTENSIONS.has(extname(entry.name).toLowerCase())) nested.push(fullPath)
        }
      }
      walk(directory)
      let imported = 0; let skipped = 0; let extractedArchives = 1
      const warnings: string[] = []
      for (const nestedPath of nested) {
        const nestedName = basename(nestedPath)
        try {
          if (statSync(nestedPath).size > TRAVEL_AUDIT_MAX_FILE_BYTES) throw new Error('nested archive exceeds the attachment size limit')
          const result = await this.extractAttachmentArchive(caseId, new Uint8Array(readFileSync(nestedPath)), nestedName, depth + 1)
          imported += result.imported
          skipped += result.skipped
          extractedArchives += result.extractedArchives
          warnings.push(...result.warnings)
        } catch (error) {
          skipped += 1
          warnings.push(`${nestedName}: ${error instanceof Error ? error.message : 'archive extraction failed'}`.slice(0, 300))
        }
      }
      const result = await this.store.importDirectory(caseId, directory)
      return { imported: result.imported + imported, skipped: result.skipped + skipped, extractedArchives, warnings }
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 200) : ''
      throw new TravelConnectorError('connector-archive-unreadable', `archive extraction failed: ${fileName}${reason === '' ? '' : `: ${reason}`}`, { cause: error })
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }

  /**
   * Import one approval as a new case, or refresh attachments on the case already linked to it.
   * @param connectorId - configured DingTalk connector id.
   * @param instanceId - approval process instance id.
   * @param options - skip reuse to retry attachment downloads for an existing linked case.
   * @returns the created or previously linked case and attachment counts.
   */
  async importDingTalkApproval(
    connectorId: string, instanceId: string, options: TravelDingTalkImportOptions = {},
  ): Promise<TravelDingTalkImportView> {
    if (instanceId.trim() === '' || instanceId.length > 300) throw new TravelConnectorError('connector-approval-invalid', 'instance id')
    const connector = this.configForDingTalk(connectorId)
    const linkedId = this.importedCaseId(connectorId, instanceId)
    const linkedDetail = linkedId === null ? null : this.store.getCase(linkedId) ?? null
    if (linkedDetail !== null && options.refreshAttachments !== true) {
      return {
        created: false, detail: linkedDetail, attachmentCount: 0, importedFiles: 0, skippedFiles: 0,
        extractedArchives: 0, warnings: [],
      }
    }
    const token = await this.dingtalkToken(connector)
    const detail = await this.fetchApprovalDetail(token, instanceId)
    const fields = parseApprovalFields(detail)
    let caseId: string
    if (linkedDetail === null) {
      const caseTitle = textOf(detail.title) || `${fields.applicant} ${fields.periodStart}`.trim() || instanceId
      const name = `${connector.label} · ${caseTitle}`.slice(0, 200)
      const created = this.store.createCase({ name, ...(fields.applicant === '' ? {} : { applicant: fields.applicant }) })
      caseId = created.case.id
      const manual: TravelManualFacts = {}
      if (fields.applicant !== '') manual.applicant = fields.applicant.slice(0, 80)
      if (fields.department !== '') manual.department = fields.department.slice(0, 120)
      if (validDate(fields.periodStart)) manual.travelStart = fields.periodStart
      if (validDate(fields.periodEnd)) manual.travelEnd = fields.periodEnd
      if (fields.claimedTotal !== null) {
        manual.claimedTotal = fields.claimedTotal
        manual.approvalTotal = fields.claimedTotal
      }
      const nights = nightsBetween(fields.periodStart, fields.periodEnd)
      if (nights !== null) manual.nights = nights
      if (Object.keys(manual).length > 0) this.store.patchCase(caseId, { manual })
    } else caseId = linkedDetail.case.id
    const initiatedAt = isoTime(detail.createTime)
    if (initiatedAt !== '') this.store.setApprovalCreatedAt(caseId, initiatedAt)

    let importedFiles = 0
    let skippedFiles = 0
    let extractedArchives = 0
    const warnings: string[] = []
    for (const attachment of fields.attachments) {
      const extension = extname(attachment.fileName).toLowerCase()
      if (!SUPPORTED_EXTENSIONS.has(extension) && !ARCHIVE_EXTENSIONS.has(extension)) {
        skippedFiles += 1
        warnings.push(`${attachment.fileName}: unsupported-file`)
        continue
      }
      try {
        const bytes = await this.downloadAttachment(token, connector, instanceId, attachment)
        if (ARCHIVE_EXTENSIONS.has(extension)) {
          const result = await this.extractAttachmentArchive(caseId, bytes, attachment.fileName)
          importedFiles += result.imported
          skippedFiles += result.skipped
          extractedArchives += result.extractedArchives
          warnings.push(...result.warnings.map(warning => `${attachment.fileName}: ${warning}`.slice(0, 300)))
        } else {
          const result = await this.store.addFile(caseId, { name: attachment.fileName, bytes })
          if (result.added) importedFiles += 1
          else skippedFiles += 1
        }
      } catch (error) {
        skippedFiles += 1
        warnings.push(`${attachment.fileName}: ${error instanceof Error ? error.message : 'import failed'}`.slice(0, 300))
      }
    }
    const nextImports = { ...this.imports(), [`${connectorId}:${instanceId}`]: caseId }
    this.writeImports(nextImports)
    if (this.approvalCache !== null) {
      this.approvalCache = {
        ...this.approvalCache,
        approvals: this.approvalCache.approvals.map(view => view.connectorId === connectorId && view.instanceId === instanceId
          ? { ...view, importedCaseId: caseId } : view),
      }
    }
    const detailAfter = this.store.getCase(caseId)
    if (detailAfter === undefined) throw new TravelAuditNotFound('case', caseId)
    return {
      created: linkedDetail === null, detail: detailAfter, attachmentCount: fields.attachments.length,
      importedFiles, skippedFiles, extractedArchives, warnings: warnings.slice(0, 20),
    }
  }


  private async xiaobuJson(
    connector: TravelXiaoBuConnectorConfig, endpoint: string, employee: string, start: string, end: string,
  ): Promise<Record<string, unknown>> {
    const params: Record<string, string> = {
      app_id: connector.appId, timestamp: String(Math.floor(Date.now() / 1000)), offset: '0',
      __page_size: '100', start_day: start, end_day: end, user_name: employee,
    }
    const signSource = Object.keys(params).filter(key => params[key] !== '').sort()
      .map(key => `${key}=${params[key]}`).join('&') + `&app_secret_key=${connector.appSecretKey}`
    const signed = { ...params, sign: createHash('md5').update(signSource, 'utf8').digest('hex').toUpperCase() }
    const url = `${connector.apiBase.replace(/\/+$/u, '')}${endpoint}?${new URLSearchParams(signed).toString()}`
    let response: Response
    try { response = await this.fetchImpl(url, { method: 'GET' }) } catch (error) {
      throw new TravelConnectorError('connector-request-failed', '小布外勤网络请求失败', { cause: error })
    }
    const payload = await this.readRemoteJson(response, '小布外勤考勤')
    if (payload.ok === false) throw new TravelConnectorError('connector-request-failed', textOf(payload.message) || textOf(payload.msg) || '小布外勤返回失败')
    if (!Array.isArray(payload.list)) throw new TravelConnectorError('connector-response-invalid', '小布外勤考勤: missing list')
    return payload
  }

  private static countRowsFor(payload: Record<string, unknown>, employee: string): number {
    if (!Array.isArray(payload.list)) return 0
    return payload.list.filter(row => isRecord(row) && (textOf(row.user_name) === '' || textOf(row.user_name) === employee)).length
  }

  /**
   * Read XiaoBu attendance for the case employee/period and store it for reference display only.
   * Attendance is not an audit input and never changes findings or the conclusion.
   * @param caseId - case to update.
   * @returns refreshed case detail and the attendance summary.
   */
  async syncAttendance(caseId: string): Promise<{ detail: TravelCaseDetail; attendance: TravelAttendanceSummaryView }> {
    const connector = this.configForXiaoBu()
    const before = this.store.getCase(caseId)
    if (before === undefined) throw new TravelAuditNotFound('case', caseId)
    const employee = before.facts.applicant.trim()
    const start = before.facts.travelStart
    const end = before.facts.travelEnd
    if (employee === '') throw new TravelConnectorError('connector-approval-invalid', 'case applicant is missing')
    if (!validDate(start) || !validDate(end) || start > end) {
      throw new TravelConnectorError('connector-approval-invalid', 'case travel period is missing or invalid')
    }
    const validPayload = await this.xiaobuJson(connector, XIAOBU_ENDPOINTS.valid, employee, start, end)
    const missingPayload = await this.xiaobuJson(connector, XIAOBU_ENDPOINTS.missing, employee, start, end)
    const validDays = new Set<string>()
    if (Array.isArray(validPayload.list)) {
      for (const user of validPayload.list) {
        if (!isRecord(user) || textOf(user.user_name) !== employee) continue
        if (!Array.isArray(user.presence_day_list)) continue
        for (const day of user.presence_day_list) {
          if (!isRecord(day) || !Array.isArray(day.presence_type_list)) continue
          const date = dateText(day.day)
          if (date === '' || date < start || date > end) continue
          const punched = day.presence_type_list.some(slot => isRecord(slot)
            && textOf(slot.click_time) !== '' && textOf(slot.click_time) !== '未打卡')
          if (punched) validDays.add(date)
        }
      }
    }
    const missingDates = new Set<string>()
    if (Array.isArray(missingPayload.list)) {
      for (const row of missingPayload.list) {
        if (!isRecord(row)) continue
        if (textOf(row.user_name) !== '' && textOf(row.user_name) !== employee) continue
        const date = dateText(row.date)
        if (date !== '' && date >= start && date <= end) missingDates.add(date)
      }
    }
    let leaveCount = 0
    let travelCount = 0
    try {
      leaveCount = TravelConnectorService.countRowsFor(
        await this.xiaobuJson(connector, XIAOBU_ENDPOINTS.leave, employee, start, end), employee,
      )
    } catch (_leaveLookupFailed) { /* Optional leave context does not change the missing-punch day count. */ }
    try {
      travelCount = TravelConnectorService.countRowsFor(
        await this.xiaobuJson(connector, XIAOBU_ENDPOINTS.travel, employee, start, end), employee,
      )
    } catch (_travelLookupFailed) { /* Optional travel context does not change the missing-punch day count. */ }
    const attendance: TravelAttendanceSummaryView = {
      employee, start, end, validDays: validDays.size, missingDays: missingDates.size,
      missingDates: [...missingDates].sort(), leaveCount, travelCount, checkedAt: new Date().toISOString(),
    }
    const detail = this.store.setAttendance(caseId, attendance)
    return { detail, attendance }
  }
}
