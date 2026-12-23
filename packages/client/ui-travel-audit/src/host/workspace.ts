/** Selected audit workspace: classified attachment copies, openable original paths, and the batch Excel summary. */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import ExcelJS from 'exceljs'
import type { TravelBatchItemView, TravelBatchState, TravelWorkspaceStatusView } from '../shared.ts'
import { TRAVEL_AUDIT_WORKFLOW, type TravelCaseDetail, type TravelFileRecord, type TravelFinding, type TravelInvoiceCategory } from '../domain.ts'
import { zh } from '../client/locales.ts'
import { evidenceFile } from '../evidence.ts'
import type { TravelAuditStore } from './store.ts'

const WORKSPACE_SUBDIR = '差旅报销审核'
const ATTACHMENT_SUBDIR = '附件'
const WORKBOOK_NAME = '差旅报销审核汇总.xlsx'

/** Service errors exposed through the stable workbench API. */
export type TravelWorkspaceErrorCode =
  | 'workspace-not-configured' | 'invalid-workspace-directory' | 'workspace-not-writable'
  | 'workspace-file-missing' | 'workspace-write-failed' | 'workspace-open-failed'

/** Typed workspace failure suitable for HTTP mapping. */
export class TravelWorkspaceError extends Error {
  /** @param code - stable code for the client. */
  constructor(readonly code: TravelWorkspaceErrorCode) {
    super(code)
    this.name = 'TravelWorkspaceError'
  }
}

interface WorkspaceConfig { version: 1; directory: string | null }

/** Result of mirroring one case into the selected workspace. */
export interface TravelWorkspaceExport {
  readonly detail: TravelCaseDetail
  readonly folderPath: string
  readonly fileCount: number
  readonly exportedAt: string
}

function text(value: string): string {
  return value.trim()
}

function safeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim()
  return cleaned === '' ? fallback : cleaned.slice(0, 80)
}

function companyOf(detail: TravelCaseDetail): string {
  const name = detail.case.name
  const separator = name.indexOf(' · ')
  return safeSegment(separator > 0 ? name.slice(0, separator) : '未分公司', '未分公司')
}

function localIsoDate(value: string): string | null {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function folderDateOf(detail: TravelCaseDetail): string {
  const approval = detail.case.approvalCreatedAt ? localIsoDate(detail.case.approvalCreatedAt) : null
  if (approval !== null) return approval
  return localIsoDate(detail.case.createdAt) ?? (detail.case.createdAt.slice(0, 10) || '未定')
}

function monthOf(detail: TravelCaseDetail): string {
  const date = folderDateOf(detail)
  return /^\d{4}-\d{2}/.test(date) ? date.slice(0, 7) : '未分类'
}

const invoiceFolders: Record<TravelInvoiceCategory, string> = {
  accommodation: '03-住宿发票', transport: '04-交通票据', toll: '05-通行费', parking: '06-停车费', other: '07-其他票据',
}

/** Pick the folder for one original attachment from its file kind and invoice categories. */
export function workspaceFileFolder(detail: TravelCaseDetail, file: TravelFileRecord): string {
  if (file.kind === 'claim') return '01-报销单'
  if (file.kind === 'approval') return '02-审批单'
  if (file.kind === 'toll-summary') return '05-通行费'
  if (file.kind === 'payment') return '08-付款记录'
  if (file.kind === 'unclassified') return '09-未识别材料'
  if (file.kind === 'other') return '10-其他材料'
  const categories = [...new Set(detail.case.invoices.filter(invoice => invoice.fileId === file.id).map(invoice => invoice.category))]
  if (categories.length === 1) return invoiceFolders[categories[0] as TravelInvoiceCategory]
  if (categories.length > 1) return '11-综合票据'
  return '12-待识别票据'
}

function caseFolder(detail: TravelCaseDetail): string {
  const date = folderDateOf(detail)
  const applicant = safeSegment(detail.facts.applicant || '未命名', '未命名')
  return join(ATTACHMENT_SUBDIR, monthOf(detail), companyOf(detail), `${date}_${applicant}_${detail.case.id.slice(0, 8)}`)
}

function pruneEmptyParents(start: string, stop: string): void {
  let current = start
  while (current !== stop) {
    const rel = relative(stop, current)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) break
    try {
      if (readdirSync(current).length > 0) break
      rmdirSync(current)
    } catch {
      break
    }
    current = dirname(current)
  }
}

function localized(key: string): string {
  return (zh as Record<string, string>)[key] ?? key
}

function interpolate(template: string, params: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name]
    return value === undefined ? match : String(value)
  })
}

function findingText(finding: TravelFinding): string {
  return interpolate(localized(`finding.${finding.code}`), finding.params)
}

function pointsText(findings: readonly TravelFinding[], status: TravelFinding['status'], files: readonly TravelFileRecord[]): string {
  const points = findings.filter(finding => finding.status === status)
  if (points.length === 0) return ''
  return points.map((finding, index) => {
    const lines = [`${index + 1}. ${findingText(finding)}`]
    if (status !== 'pass' && finding.evidence.length > 0) {
      const paths = [...new Set(finding.evidence
        .map(evidence => evidenceFile(evidence, files))
        .filter((file): file is TravelFileRecord => file !== null)
        .map(file => file.workspacePath)
        .filter((path): path is string => typeof path === 'string' && path !== ''))]
      if (paths.length > 0) lines.push(`   原件位置：${paths.join('；')}`)
      lines.push(`   证据单元格：${finding.evidence.join('；')}`)
    }
    return lines.join('\n')
  }).join('\n')
}

function conclusionLabel(item: TravelBatchItemView): string {
  if (item.error !== null) return localized('audit.conclusion.error')
  if (item.conclusion === null) return localized('audit.conclusion.unreviewed')
  return localized(`audit.conclusion.${item.conclusion}`)
}

function caseFolderOf(item: TravelBatchItemView): string {
  const path = item.files.find(file => file.workspacePath)?.workspacePath ?? ''
  return path === '' ? '' : dirname(dirname(path))
}

function claimFilePath(item: TravelBatchItemView): string {
  const claim = item.files.find(file => file.kind === 'claim' && file.workspacePath)
  return claim?.workspacePath ?? ''
}

const execFileAsync = promisify(execFile)

function openWithDefaultApplication(path: string): Promise<void> {
  const env = { ...process.env, DSH_TRAVEL_AUDIT_OPEN_FILE: path }
  if (process.platform === 'win32') {
    return execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Start-Process -FilePath $env:DSH_TRAVEL_AUDIT_OPEN_FILE",
    ], { env, windowsHide: true, timeout: 15_000 }).then(() => undefined)
  }
  if (process.platform === 'darwin') {
    return execFileAsync('open', [path], { timeout: 15_000 }).then(() => undefined)
  }
  return execFileAsync('xdg-open', [path], { timeout: 15_000 }).then(() => undefined)
}

/** Own the selected workspace config, classified mirrors, and the batch Excel report. */
export class TravelWorkspaceService {
  /** @param store - durable travel audit store. @param configRoot - local travel-audit state directory. */
  constructor(private readonly store: TravelAuditStore, private readonly configRoot: string) {}

  private get configFile(): string { return join(this.configRoot, 'workspace.json') }

  private readDirectory(): string | null {
    if (!existsSync(this.configFile)) return null
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.configFile, 'utf8'))
      if (typeof parsed === 'object' && parsed !== null && 'version' in parsed && parsed.version === 1
        && 'directory' in parsed && (parsed.directory === null || typeof parsed.directory === 'string')) {
        return parsed.directory === null ? null : text(parsed.directory)
      }
    } catch {
      throw new TravelWorkspaceError('invalid-workspace-directory')
    }
    throw new TravelWorkspaceError('invalid-workspace-directory')
  }

  /** Read the selected workspace and latest summary metadata. */
  getStatus(): TravelWorkspaceStatusView {
    const directory = this.readDirectory()
    if (directory === null) return { directory: null, exists: false, summaryPath: null, summaryUpdatedAt: null }
    const exists = existsSync(directory) && statSync(directory).isDirectory()
    const summaryPath = join(directory, WORKSPACE_SUBDIR, WORKBOOK_NAME)
    const summaryExists = exists && existsSync(summaryPath)
    return {
      directory, exists,
      summaryPath: summaryExists ? summaryPath : null,
      summaryUpdatedAt: summaryExists ? statSync(summaryPath).mtime.toISOString() : null,
    }
  }

  private requireDirectory(): string {
    const directory = this.readDirectory()
    if (directory === null) throw new TravelWorkspaceError('workspace-not-configured')
    try {
      mkdirSync(directory, { recursive: true })
      accessSync(directory, constants.W_OK)
      if (!statSync(directory).isDirectory()) throw new TravelWorkspaceError('invalid-workspace-directory')
      return directory
    } catch (error) {
      if (error instanceof TravelWorkspaceError) throw error
      throw new TravelWorkspaceError('workspace-not-writable')
    }
  }

  /**
   * Save the selected workspace directory as an absolute path.
   * @param directory - user-selected directory.
   * @returns refreshed workspace metadata.
   */
  setDirectory(directory: string): TravelWorkspaceStatusView {
    const raw = directory.trim()
    if (raw === '' || raw.length > 2000 || raw.includes('\u0000') || !isAbsolute(raw)) {
      throw new TravelWorkspaceError('invalid-workspace-directory')
    }
    const target = resolve(raw)
    try {
      if (existsSync(target) && !statSync(target).isDirectory()) throw new TravelWorkspaceError('invalid-workspace-directory')
      mkdirSync(target, { recursive: true })
      accessSync(target, constants.W_OK)
    } catch (error) {
      if (error instanceof TravelWorkspaceError) throw error
      throw new TravelWorkspaceError('workspace-not-writable')
    }
    const temporary = `${this.configFile}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.configFile), { recursive: true })
      writeFileSync(temporary, JSON.stringify({ version: 1, directory: target } satisfies WorkspaceConfig, null, 2) + '\n')
      renameSync(temporary, this.configFile)
    } catch {
      throw new TravelWorkspaceError('workspace-write-failed')
    }
    return this.getStatus()
  }

  /**
   * Copy every original of one case into category folders and remember the actual paths.
   * @param detail - current case detail.
   * @returns refreshed detail and export metadata.
   */
  exportCase(detail: TravelCaseDetail): TravelWorkspaceExport {
    const root = join(this.requireDirectory(), WORKSPACE_SUBDIR)
    const relativeFolder = caseFolder(detail)
    const folderPath = join(root, relativeFolder)
    const attachmentRoot = join(root, ATTACHMENT_SUBDIR)
    const oldFolders = new Set<string>()
    const previousPaths = new Set<string>()
    for (const file of detail.case.files) {
      const previous = file.workspacePath
      if (previous === undefined || previous === null) continue
      previousPaths.add(previous)
      const oldFolder = dirname(dirname(previous))
      const rel = relative(attachmentRoot, oldFolder)
      if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && oldFolder !== folderPath) oldFolders.add(oldFolder)
    }
    const used = new Set<string>()
    const paths: Record<string, string> = {}
    for (const file of detail.case.files) {
      const sub = workspaceFileFolder(detail, file)
      const baseName = safeSegment(file.name, file.id)
      let name = baseName
      let n = 2
      while (used.has(`${sub}/${name}`)) {
        const dot = baseName.lastIndexOf('.')
        name = dot > 0 ? `${baseName.slice(0, dot)} (${n})${baseName.slice(dot)}` : `${baseName} (${n})`
        n += 1
      }
      used.add(`${sub}/${name}`)
      const target = join(root, relativeFolder, sub, name)
      const relativeTarget = relative(root, target)
      if (relativeTarget.startsWith('..') || isAbsolute(relativeTarget)) throw new TravelWorkspaceError('invalid-workspace-directory')
      const bytes = this.store.getFileBytes(detail.case.id, file.id)?.bytes
      if (bytes === undefined) throw new TravelWorkspaceError('workspace-file-missing')
      mkdirSync(dirname(target), { recursive: true })
      const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
      try {
        writeFileSync(temporary, bytes)
        renameSync(temporary, target)
      } catch {
        throw new TravelWorkspaceError('workspace-write-failed')
      }
      paths[file.id] = target
    }
    const next = this.store.setWorkspacePaths(detail.case.id, paths)
    const suffix = `_${detail.case.id.slice(0, 8)}`
    for (const oldFolder of oldFolders) {
      const rel = relative(attachmentRoot, oldFolder)
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || !rel.endsWith(suffix)) continue
      try {
        rmSync(oldFolder, { recursive: true, force: true })
        pruneEmptyParents(dirname(oldFolder), attachmentRoot)
      } catch (_oldFolderCleanupFailed) {
        // Fresh paths are already committed; stale copy cleanup is best-effort.
      }
    }
    const currentPaths = new Set(Object.values(paths))
    const knownHashes = new Set(detail.case.files.map(file => file.sha256))
    for (const categoryEntry of readdirSync(folderPath, { withFileTypes: true })) {
      if (!categoryEntry.isDirectory()) continue
      const categoryDir = join(folderPath, categoryEntry.name)
      for (const fileEntry of readdirSync(categoryDir, { withFileTypes: true })) {
        if (!fileEntry.isFile()) continue
        const stalePath = join(categoryDir, fileEntry.name)
        if (currentPaths.has(stalePath)) continue
        try {
          const digest = createHash('sha256').update(readFileSync(stalePath)).digest('hex')
          if (!knownHashes.has(digest)) continue
          rmSync(stalePath, { force: true })
          pruneEmptyParents(categoryDir, attachmentRoot)
        } catch (_uncertainStaleCopy) {
          // Leave anything that cannot be matched safely; fresh paths are already committed.
        }
      }
    }
    for (const previousPath of previousPaths) {
      if (currentPaths.has(previousPath)) continue
      const rel = relative(attachmentRoot, previousPath)
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
      try {
        rmSync(previousPath, { force: true })
        pruneEmptyParents(dirname(previousPath), attachmentRoot)
      } catch (_staleFileCleanupFailed) {
        // Fresh paths are already committed; stale category copies are best-effort cleanup.
      }
    }
    return { detail: next, folderPath, fileCount: Object.keys(paths).length, exportedAt: new Date().toISOString() }
  }

  /**
   * Read one already mirrored original, addressed only by case and file ids.
   * @param caseId - owning case id.
   * @param fileId - file id.
   * @returns file bytes and content type, or undefined when no mirrored file exists.
   */
  readWorkspaceFile(caseId: string, fileId: string): { bytes: Buffer; fileName: string; contentType: string } | undefined {
    const detail = this.store.getCase(caseId)
    const file = detail?.case.files.find(item => item.id === fileId)
    const path = file?.workspacePath ?? null
    if (file === undefined || path === null || !existsSync(path)) return undefined
    const original = this.store.getFileBytes(caseId, fileId)
    if (original === undefined) return undefined
    return { bytes: readFileSync(path), fileName: file.name, contentType: original.contentType }
  }

  /** Read the latest generated summary workbook for browser download.
   * @returns summary bytes and spreadsheet content type, or undefined when no summary exists.
   */
  readSummary(): { bytes: Buffer; fileName: string; contentType: string } | undefined {
    const directory = this.readDirectory()
    if (directory === null) return undefined
    const path = join(directory, WORKSPACE_SUBDIR, WORKBOOK_NAME)
    if (!existsSync(path)) return undefined
    return {
      bytes: readFileSync(path), fileName: WORKBOOK_NAME,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }
  }

  /**
   * Hand a previously mirrored original to the operating system's default viewer.
   * @param caseId - owning case id.
   * @param fileId - file id.
   * @returns after the OS accepted the open request.
   */
  async openWorkspaceFile(caseId: string, fileId: string): Promise<void> {
    let detail = this.store.getCase(caseId)
    let file = detail?.case.files.find(item => item.id === fileId)
    if (detail === undefined || file === undefined) throw new TravelWorkspaceError('workspace-file-missing')
    if (file.workspacePath === undefined || file.workspacePath === null) {
      if (this.getStatus().directory === null) throw new TravelWorkspaceError('workspace-not-configured')
      detail = this.exportCase(detail).detail
      file = detail.case.files.find(item => item.id === fileId)
      if (file === undefined) throw new TravelWorkspaceError('workspace-file-missing')
    }
    const path = file.workspacePath ?? null
    if (path === null || !existsSync(path) || !statSync(path).isFile()) {
      throw new TravelWorkspaceError('workspace-file-missing')
    }
    try {
      await openWithDefaultApplication(path)
    } catch {
      throw new TravelWorkspaceError('workspace-open-failed')
    }
  }

  /** Hand the latest Excel summary workbook to the operating system's default viewer.
   * @returns after the OS accepted the open request.
   */
  async openSummary(): Promise<void> {
    const summaryPath = this.getStatus().summaryPath
    if (summaryPath === null) throw new TravelWorkspaceError('workspace-file-missing')
    try {
      await openWithDefaultApplication(summaryPath)
    } catch {
      throw new TravelWorkspaceError('workspace-open-failed')
    }
  }

  /** Default destination for the latest pair of batch summary and classified attachments. */
  get workDir(): string | null {
    const directory = this.readDirectory()
    return directory === null ? null : join(directory, WORKSPACE_SUBDIR)
  }

  /**
   * Write the current batch result to a styled Excel workbook in the selected workspace.
   * @param state - finished batch snapshot.
   * @returns absolute path of the workbook.
   */
  async writeBatchSummary(state: TravelBatchState): Promise<string> {
    const directory = this.requireDirectory()
    const workDir = join(directory, WORKSPACE_SUBDIR)
    mkdirSync(workDir, { recursive: true })
    const path = join(workDir, WORKBOOK_NAME)
    const workbook = new ExcelJS.Workbook()
    workbook.creator = 'DeepSeek Harness · 差旅报销审核'
    workbook.created = new Date()
    const sheet = workbook.addWorksheet('审核汇总')
    const widths = [6, 16, 32, 12, 14, 22, 12, 12, 12, 12, 12, 52, 44, 44, 10, 10, 10, 24, 16, 46, 42, 20] as const
    const headers = [
      '序号', '公司', '标题', '员工姓名', '部门', '出差时间', '表格金额', '发票金额', '建议应付', '审核调整', '结论',
      '不通过点', '人工核对点', '通过点', '票据张数', '未读票据', '打卡天数', '未打卡日期', '钉钉链接', '附件文件夹', '报销单原件', '处理错误',
    ]
    sheet.columns = headers.map((header, index) => ({ header, width: widths[index] ?? 12 }))
    const head = sheet.getRow(1)
    head.font = { bold: true, color: { argb: 'FF1F3864' } }
    head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } }
    head.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
    head.height = 30
    for (const [index, item] of state.items.entries()) {
      const row = sheet.addRow([
        index + 1, item.connectorLabel, item.title, item.applicant, item.department,
        item.periodStart === '' ? '' : `${item.periodStart} → ${item.periodEnd}`,
        item.claimedTotal ?? '', item.invoiceSummary?.total ?? '', item.estimatedPayable ?? '', item.estimatedAdjustment ?? '',
        conclusionLabel(item), pointsText(item.findings, 'fail', item.files), pointsText(item.findings, 'manual', item.files),
        pointsText(item.findings, 'pass', item.files), item.invoiceSummary?.uniqueCount ?? '', item.invoiceSummary?.unreadableCount ?? '',
        item.attendance?.validDays ?? '', item.attendance?.missingDates.join('、') ?? '', '',
        caseFolderOf(item), claimFilePath(item), item.error ?? '',
      ])
      row.alignment = { vertical: 'top', wrapText: true }
      for (const column of [12, 13, 14, 18, 20, 21]) row.getCell(column).alignment = { vertical: 'top', wrapText: true }
      if (item.link !== null) {
        row.getCell(19).value = { text: '打开审批', hyperlink: item.link }
        row.getCell(19).font = { color: { argb: 'FF0563C1' }, underline: true }
      }
      const conclusionCell = row.getCell(11)
      if (item.conclusion === 'passed') conclusionCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } }
      else if (item.conclusion === 'failed') conclusionCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFCE4D6' } }
      else if (item.conclusion === 'needs-review') conclusionCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } }
    }
    const lastRow = sheet.rowCount
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: lastRow, column: headers.length } }
    sheet.views = [{ state: 'frozen', xSplit: 2, ySplit: 1 }]
    if (lastRow >= 1) {
      const total = sheet.addRow(['合计', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', ''])
      total.font = { bold: true }
    }

    const overview = workbook.addWorksheet('批次概览')
    overview.columns = [{ header: '项目', width: 24 }, { header: '内容', width: 110 }]
    const counts = {
      passed: state.items.filter(item => item.conclusion === 'passed').length,
      review: state.items.filter(item => item.conclusion === 'needs-review').length,
      failed: state.items.filter(item => item.conclusion === 'failed').length,
      error: state.items.filter(item => item.error !== null).length,
    }
    const totalClaimed = state.items.reduce((sum, item) => sum + (item.claimedTotal ?? 0), 0)
    const totalPayable = state.items.reduce((sum, item) => sum + (item.estimatedPayable ?? 0), 0)
    const rate = state.total === 0 ? 0 : counts.passed / state.total
    overview.addRows([
      ['生成时间', new Date().toLocaleString('zh-CN', { hour12: false })],
      ['规则', `travel.audit v${TRAVEL_AUDIT_WORKFLOW.version} · 规则 v${TRAVEL_AUDIT_WORKFLOW.rulesVersion}`],
      ['审批总数', state.total],
      ['通过', counts.passed],
      ['需人工复核', counts.review],
      ['不通过', counts.failed],
      ['处理异常', counts.error],
      ['通过率', rate],
      ['申报金额合计', Math.round(totalClaimed * 100) / 100],
      ['建议应付合计', Math.round(totalPayable * 100) / 100],
      ['汇总表', path],
      ['说明', '不通过点、人工核对点内列出的原件位置均为所选工作区中的实际文件路径；附件按公司、月份、报销单及票据类别分类保存。'],
    ])
    const overviewHead = overview.getRow(1)
    overviewHead.font = { bold: true }
    overviewHead.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } }
    overview.getCell('B9').numFmt = '0.0%'
    overview.getColumn(2).alignment = { wrapText: true, vertical: 'top' }
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      await workbook.xlsx.writeFile(temp)
      renameSync(temp, path)
    } catch {
      throw new TravelWorkspaceError('workspace-write-failed')
    }
    return path
  }
}
