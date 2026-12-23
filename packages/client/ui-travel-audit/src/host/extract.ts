/** Deterministic extraction for reimbursement workbooks, standards workbooks, and electronic invoice PDFs. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import ExcelJS, { type CellValue, type Worksheet } from 'exceljs'
import type {
  TravelClaimAmounts, TravelClaimEvidence, TravelClaimParse, TravelExtractWarning,
  TravelFileKind, TravelInvoiceCategory, TravelInvoiceRecord, TravelStandardRow,
} from '../domain.ts'
import { TRAVEL_AUDIT_RULES } from '../domain.ts'
import { recognizeImageText } from './ocr.ts'
import { ocrPdfPageImages } from './pdf-ocr.ts'

/** An input workbook or PDF could not be read by the bounded extractor. */
export class TravelExtractError extends Error {
  /** @param code - stable failure code for the API. */
  constructor(readonly code: 'invalid-workbook' | 'invalid-pdf') {
    super(code)
    this.name = 'TravelExtractError'
  }
}

const MAX_SHEET_ROWS = 500
const MAX_SHEET_COLUMNS = 60
const MAX_PDF_PAGES = 200
const pdfjsRoot = dirname(dirname(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs'))))
const pdfjsAssetPath = (name: string): string => `${join(pdfjsRoot, name).replaceAll('\\', '/')}/`
const pdfjsCMapUrl = pdfjsAssetPath('cmaps')
const pdfjsStandardFontDataUrl = pdfjsAssetPath('standard_fonts')

function arrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function sheetBounds(ws: Worksheet): { rows: number; columns: number } {
  return {
    rows: Math.min(ws.rowCount > 0 ? ws.rowCount : 0, MAX_SHEET_ROWS),
    columns: Math.min(ws.columnCount > 0 ? ws.columnCount : 0, MAX_SHEET_COLUMNS),
  }
}

function valueText(value: CellValue): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  const record = value as {
    richText?: Array<{ text?: string }>
    text?: unknown
    result?: CellValue
    formula?: unknown
    error?: unknown
  }
  if (Array.isArray(record.richText)) return record.richText.map(part => part.text ?? '').join('').trim()
  if (typeof record.text === 'string') return record.text.trim()
  if (record.result !== undefined) return valueText(record.result)
  return ''
}

function valueNumber(value: CellValue): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const raw = valueText(value).replace(/\s/g, '')
  // Never turn a comma-separated note such as "6，11，12，19" into one giant amount.
  if (raw === '' || !/^-?(?:\d{1,3}(?:[,，]\d{3})+|\d+)(?:\.\d+)?$/.test(raw)) return null
  const number = Number(raw.replace(/[,，]/g, ''))
  return Number.isFinite(number) ? number : null
}

function looksLikeDetailDate(raw: string): boolean {
  const value = raw.trim()
  if (/^\d{1,2}\s*月\s*\d{1,2}\s*(?:日|号)?/u.test(value))
    return true
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/u.test(value) || /^\d{1,2}[-/]\d{1,2}(?:\D|$)/u.test(value)) return true
  if (!/^\d{5}$/u.test(value)) return false
  const serial = Number(value)
  return Number.isFinite(serial) && serial >= 20000 && serial <= 80000
}

function finalNumberInText(raw: string): number | null {
  const matches = [...raw.matchAll(/(?:^|[^\d.])((?:\d{1,3}(?:[,，]\d{3})+|\d+)(?:\.\d+)?)/g)]
  const last = matches.at(-1)?.[1]
  if (last === undefined) return null
  const value = Number(last.replace(/[,，]/g, ''))
  return Number.isFinite(value) ? value : null
}

function rowTexts(ws: Worksheet, r: number, columns: number): string[] {
  const values: string[] = []
  for (let c = 1; c <= columns; c++) values.push(valueText(ws.getCell(r, c).value))
  return values
}

function hasCell(ws: Worksheet, r: number, columns: number, needle: RegExp): boolean {
  return rowTexts(ws, r, columns).some(value => needle.test(value))
}

function parseHeaderNumber(raw: string): number | null {
  const normalized = raw.replace(/,/g, '').replace(/\s+/g, '')
  const match = /-?\d+(?:\.\d+)?/.exec(normalized)
  if (match === null) return null
  const number = Number(match[0])
  return Number.isFinite(number) ? number : null
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function isoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`
}

function parsePeriod(raw: string): { start: string; end: string } | null {
  const match = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?\s*[-—–~至到]\s*(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日?/u.exec(raw)
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const endYear = match[4] === undefined ? year : Number(match[4])
  const endMonth = Number(match[5])
  const endDay = Number(match[6])
  if (![year, month, day, endYear, endMonth, endDay].every(Number.isFinite)) return null
  return { start: isoDate(year, month, day), end: isoDate(endYear, endMonth, endDay) }
}

function compactLabel(raw: string): string {
  return raw.replace(/\s+/g, '').replace(/[：:]$/, '')
}

function personFromText(raw: string): string {
  const match = /(?:报销人|申请人)\s*[:：]\s*([\p{Script=Han}·]{2,12})/u.exec(raw)
  return match?.[1]?.trim() ?? ''
}

function departmentFromText(raw: string): string {
  const match = /部门\s*[:：]\s*([^\s|｜]+)/u.exec(raw)
  return match?.[1]?.replace(/[，,。;；]+$/u, '').trim() ?? ''
}

function purposeFromText(raw: string): string {
  const match = /出差事由\s*[:：]\s*([^\n]+)/u.exec(raw)
  return match?.[1]?.trim() ?? ''
}

function claimSheetScore(ws: Worksheet): number {
  const { rows, columns } = sheetBounds(ws)
  let score = 0
  for (let r = 1; r <= Math.min(rows, 80); r++) {
    for (let c = 1; c <= columns; c++) {
      const value = valueText(ws.getCell(r, c).value)
      if (value.includes('报销共计') || value.includes('报销合计')) score += 5
      if (value.includes('过路费') || value.includes('通行费')) score += 2
      if (value.replace(/\s+/g, '') === '日期') score += 1
      if (value.includes('差旅费报销')) score += 1
    }
  }
  return score
}

interface ClaimGrid {
  readonly ws: Worksheet
  readonly rows: number
  readonly columns: number
}

function claimGrid(ws: Worksheet): ClaimGrid {
  const bounds = sheetBounds(ws)
  return { ws, rows: bounds.rows, columns: bounds.columns }
}

function cellAddress(ws: Worksheet, r: number, c: number): string {
  return ws.getCell(r, c).address
}

function findTextRow(grid: ClaimGrid, needle: RegExp, from = 1): { r: number; c: number } | null {
  for (let r = from; r <= grid.rows; r++) {
    for (let c = 1; c <= grid.columns; c++) {
      if (needle.test(valueText(grid.ws.getCell(r, c).value))) return { r, c }
    }
  }
  return null
}

function findHeaderColumn(grid: ClaimGrid, needle: RegExp, maxRow = 12): number | null {
  for (let r = 1; r <= Math.min(maxRow, grid.rows); r++) {
    for (let c = 1; c <= grid.columns; c++) {
      if (needle.test(valueText(grid.ws.getCell(r, c).value))) return c
    }
  }
  return null
}

function headerRowFor(grid: ClaimGrid, headerColumn: number | null): number {
  if (headerColumn === null) return 4
  for (let r = 1; r <= Math.min(12, grid.rows); r++) {
    if (valueText(grid.ws.getCell(r, headerColumn).value).trim() !== '') return r
  }
  return 4
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100
}

function emptyAmounts(): TravelClaimAmounts {
  return {
    oilSubsidy: null, carAllowance: null, accommodation: null, toll: null, meal: null,
    transportSubsidy: null, transportTickets: null, parking: null, other: null,
  }
}

function classifyClaimField(raw: string): keyof TravelClaimAmounts | null {
  const label = compactLabel(raw)
  if (label === '' || label.length > 28) return null
  if (/车补|车补助/.test(label)) return 'carAllowance'
  if (/油补|油费补贴/.test(label)) return 'oilSubsidy'
  if (/住宿/.test(label)) return 'accommodation'
  if (/过路|通行费/.test(label)) return 'toll'
  if (/餐补|餐费补贴|伙食/.test(label)) return 'meal'
  if (/市内交通|交通补贴/.test(label)) return 'transportSubsidy'
  if (/车船|机票|火车|高铁/.test(label)) return 'transportTickets'
  if (/停车/.test(label)) return 'parking'
  return null
}

function numericRightmost(ws: Worksheet, r: number, afterColumn: number, columns: number): { value: number; column: number } | null {
  for (let c = columns; c > afterColumn; c--) {
    const value = valueNumber(ws.getCell(r, c).value)
    if (value !== null) return { value, column: c }
  }
  return null
}

function inspectClaimGrid(grid: ClaimGrid, fileName: string, sheetName: string): TravelClaimParse {
  const { ws, rows, columns } = grid
  const warnings: TravelExtractWarning[] = []
  const evidence: { -readonly [K in keyof TravelClaimEvidence]: string } = {}
  let applicant = ''
  let department = ''
  let purpose = ''
  let periodStart = ''
  let periodEnd = ''
  let total: number | null = null
  let km: number | null = null

  for (let r = 1; r <= rows; r++) {
    for (let c = 1; c <= columns; c++) {
      const raw = valueText(ws.getCell(r, c).value)
      if (raw === '') continue
      if (applicant === '') applicant = personFromText(raw)
      if (department === '') department = departmentFromText(raw)
      if (purpose === '') purpose = purposeFromText(raw)
      if (periodStart === '') {
        const period = parsePeriod(raw)
        if (period !== null) {
          periodStart = period.start
          periodEnd = period.end
        }
      }
      if (total === null) {
        const totalRow = /报销(?:共计|合计|总额)/u.test(raw) ? r : -1
        if (totalRow !== -1) {
          const found = numericRightmost(ws, totalRow, c, columns)
          if (found !== null) {
            total = roundTwo(found.value)
            evidence.total = cellAddress(ws, totalRow, found.column)
          }
        }
      }
    }
  }
  if (total === null) warnings.push('claim-total-missing')
  if (periodStart === '') warnings.push('claim-items-missing')

  const amounts = emptyAmounts()
  let tollLineTotal: number | null = null
  const detailHeaderColumn = findHeaderColumn(grid, /过路费|通行费/u)
  const detailHeaderRow = headerRowFor(grid, detailHeaderColumn)
  const detailEnd = findTextRow(grid, /^合计$/u, detailHeaderRow + 1)?.r ?? rows + 1
  if (detailHeaderColumn !== null) {
    let lineTotal = 0
    let lineCount = 0
    let firstLineRow: number | null = null
    let lastLineRow: number | null = null
    for (let r = detailHeaderRow + 1; r < detailEnd; r++) {
      const dateText = valueText(ws.getCell(r, 1).value)
      const amount = valueNumber(ws.getCell(r, detailHeaderColumn).value)
      if (amount === null || amount === 0) continue
      if (!looksLikeDetailDate(dateText)) continue
      lineTotal += amount
      lineCount += 1
      firstLineRow ??= r
      lastLineRow = r
    }
    if (lineCount > 0 && firstLineRow !== null && lastLineRow !== null) {
      const cellRange = `${ws.getCell(firstLineRow, detailHeaderColumn).address}:${ws.getCell(lastLineRow, detailHeaderColumn).address}`
      evidence.tollLineTotal = cellRange
      tollLineTotal = roundTwo(lineTotal)
    }
  }

  // Travel tickets are usually a detail column with a total on the 合计 row, not a labelled summary row.
  const ticketHeaderColumn = findHeaderColumn(grid, /车船票费用/u)
  if (ticketHeaderColumn !== null) {
    let ticketTotal = 0
    let ticketCount = 0
    let firstTicketRow: number | null = null
    let lastTicketRow: number | null = null
    for (let r = detailHeaderRow + 1; r < detailEnd; r++) {
      if (!looksLikeDetailDate(valueText(ws.getCell(r, 1).value))) continue
      const amount = valueNumber(ws.getCell(r, ticketHeaderColumn).value)
      if (amount === null || amount === 0) continue
      ticketTotal += amount
      ticketCount += 1
      firstTicketRow ??= r
      lastTicketRow = r
    }
    if (ticketCount > 0 && firstTicketRow !== null && lastTicketRow !== null) {
      amounts.transportTickets = roundTwo(ticketTotal)
      evidence.transportTickets = `${ws.getCell(firstTicketRow, ticketHeaderColumn).address}:${ws.getCell(lastTicketRow, ticketHeaderColumn).address}`
    }
  }

  // Summary rows are scanned after the detail table. Labels in the first columns select the amount category.
  for (let r = detailHeaderRow + 1; r <= rows; r++) {
    const rowLabels: string[] = []
    for (let c = 1; c <= Math.min(4, columns); c++) rowLabels.push(valueText(ws.getCell(r, c).value))
    const rowJoined = rowTexts(ws, r, columns).join(' ')
    if (/报销人|报销共计|报销合计/u.test(rowJoined)) continue
    if (looksLikeDetailDate(valueText(ws.getCell(r, 1).value))) continue
    let category: keyof TravelClaimAmounts | null = null
    let labelColumn: number | null = null
    for (let c = 1; c <= Math.min(4, columns); c++) {
      const label = rowLabels[c - 1] ?? ''
      const matched = classifyClaimField(label)
      if (matched !== null) { category = matched; labelColumn = c; break }
    }
    if (category === null && /^自驾$/u.test(valueText(ws.getCell(r, 4).value)) && /公里|里程|km/iu.test(rowTexts(ws, r - 1, columns).join(' '))) {
      category = 'oilSubsidy'
      labelColumn = 4
    }
    if (category !== null && labelColumn !== null) {
      let found = numericRightmost(ws, r, labelColumn, columns)
      if (found === null) {
        const labelText = valueText(ws.getCell(r, labelColumn).value)
        // Embedded amounts such as "车补500" are safe only in a short label, not in a descriptive sentence.
        if (/^[\p{Script=Han}A-Za-z]{1,8}\d[\d,]*(?:\.\d+)?\s*(?:元)?$/u.test(labelText)) {
          const embedded = finalNumberInText(labelText)
          if (embedded !== null) found = { value: embedded, column: labelColumn }
        }
      }
      if (found !== null) {
        amounts[category] = roundTwo(found.value)
        evidence[category] = cellAddress(ws, r, found.column)
      }
    }
  }

  // Some templates state oil as a formula in a description instead of a labelled money row.
  if (amounts.oilSubsidy === null) {
    for (let r = detailHeaderRow + 1; r <= rows; r++) {
      const texts = rowTexts(ws, r, columns)
      const index = texts.findIndex(text => /油补/u.test(text) && /[=＝]/u.test(text))
      if (index === -1) continue
      const matches = [...(texts[index] ?? '').matchAll(/[=＝]\s*[¥￥]?\s*([0-9][0-9,]*(?:\.\d+)?)\s*元?/gu)]
      const amount = Number((matches.at(-1)?.[1] ?? '').replace(/,/g, ''))
      if (Number.isFinite(amount) && amount > 0) {
        amounts.oilSubsidy = roundTwo(amount)
        evidence.oilSubsidy = cellAddress(ws, r, index + 1)
        break
      }
    }
  }

  // "吃住补贴" is a combined board-and-lodging allowance in one template; its 合计 row is the claim amount.
  if (amounts.accommodation === null && detailEnd <= rows) {
    const perDiemColumn = findHeaderColumn(grid, /吃住补贴/u)
    if (perDiemColumn !== null) {
      const amount = valueNumber(ws.getCell(detailEnd, perDiemColumn).value)
      if (amount !== null && amount > 0) {
        amounts.accommodation = roundTwo(amount)
        evidence.accommodation = cellAddress(ws, detailEnd, perDiemColumn)
      }
    }
  }

  // "Other expenses" are rows with an amount in the header's other-expense column and no category label.
  const otherColumn = findHeaderColumn(grid, /其他费用|其他金额/u)
  if (otherColumn !== null) {
    let otherTotal = 0
    let otherFound = false
    for (let r = detailHeaderRow + 1; r < detailEnd; r++) {
      const label = valueText(ws.getCell(r, 1).value)
      if (/合计/u.test(label)) continue
      if (!looksLikeDetailDate(valueText(ws.getCell(r, 1).value))) continue
      const candidate = valueNumber(ws.getCell(r, otherColumn).value)
      if (candidate === null) continue
      const rowLabels = rowTexts(ws, r, Math.min(4, columns)).join(' ')
      if (classifyClaimField(rowLabels) !== null) continue
      if (/报销人|报销共计|报销合计/u.test(rowTexts(ws, r, columns).join(' '))) continue
      // Skip the grand-total rows that store their label in another column.
      if (rowTexts(ws, r, columns).some(text => /^(?:合计|总计)$/u.test(text))) continue
      otherTotal += candidate
      otherFound = true
      if (evidence.other === undefined) evidence.other = cellAddress(ws, r, otherColumn)
    }
    if (otherFound) amounts.other = roundTwo(otherTotal)
  }
  if (amounts.other === null) amounts.other = 0

  const lowerStart = Math.max(detailHeaderRow, 1)
  for (let r = lowerStart; r <= rows && km === null; r++) {
    for (let c = 1; c <= columns; c++) {
      const raw = valueText(ws.getCell(r, c).value)
      const match = /实际公里\s*[:：]?\s*([0-9,]+(?:\.\d+)?)\s*(?:km|公里)/iu.exec(raw)
        ?? /合计\s*[:：]?\s*([0-9,]+(?:\.\d+)?)\s*公里/u.exec(raw)
        ?? /(?:行驶|里程)[^0-9]{0,5}([0-9,]+(?:\.\d+)?)\s*公里/u.exec(raw)
      if (match !== null) {
        const parsed = Number((match[1] ?? '').replace(/,/g, ''))
        if (Number.isFinite(parsed)) {
          km = roundTwo(parsed)
          evidence.km = cellAddress(ws, r, c)
          break
        }
      }
    }
  }
  if (km === null) warnings.push('claim-km-missing')

  const detailTotal = tollLineTotal
  if (amounts.oilSubsidy === null && amounts.carAllowance === null && amounts.accommodation === null
    && amounts.toll === null && amounts.meal === null && amounts.transportSubsidy === null
    && amounts.transportTickets === null && amounts.parking === null && amounts.other === 0) {
    warnings.push('claim-items-missing')
  }
  if (detailTotal !== null && amounts.toll === null && detailTotal > 0) amounts.toll = detailTotal

  return {
    fileName, sheetName, applicant, department, purpose,
    periodStart, periodEnd, amounts, total, km,
    tollLineTotal: detailTotal, evidence, warnings,
  }
}

/**
 * Parse a reimbursement form workbook. The sheet is chosen by recognized claim headings rather than by file name.
 * @param bytes - XLSX bytes.
 * @param fileName - original file name used only as a provenance label.
 * @returns the parsed claim facts.
 * @throws TravelExtractError when the workbook cannot be decoded.
 */
export async function parseTravelClaimWorkbook(bytes: Uint8Array, fileName: string): Promise<TravelClaimParse | null> {
  const workbook = new ExcelJS.Workbook()
  try {
    await workbook.xlsx.load(arrayBufferCopy(bytes))
  } catch {
    throw new TravelExtractError('invalid-workbook')
  }
  let best: { ws: Worksheet; score: number } | null = null
  for (const ws of workbook.worksheets) {
    const score = claimSheetScore(ws)
    if (best === null || score > best.score) best = { ws, score }
  }
  if (best === null || best.score < 3) return null
  return inspectClaimGrid(claimGrid(best.ws), fileName, best.ws.name)
}

function findColumn(headers: string[], pattern: RegExp): number | null {
  for (let i = 0; i < headers.length; i++) if (pattern.test(headers[i] ?? '')) return i + 1
  return null
}

/**
 * Parse the employee rows and notes from the reimbursement standard workbook.
 * Merged department/company cells are carried down; per-person rows are never inferred from neighbours.
 * @param bytes - XLSX bytes.
 * @returns employee standard rows, supplementary rules, and extraction warnings.
 * @throws TravelExtractError when the workbook cannot be decoded.
 */
export async function parseTravelStandardWorkbook(bytes: Uint8Array): Promise<{
  rows: TravelStandardRow[]
  generalRules: string[]
  warnings: TravelExtractWarning[]
}> {
  const workbook = new ExcelJS.Workbook()
  try {
    await workbook.xlsx.load(arrayBufferCopy(bytes))
  } catch {
    throw new TravelExtractError('invalid-workbook')
  }
  const ws = workbook.worksheets[0]
  if (ws === undefined) return { rows: [], generalRules: [], warnings: ['standard-header-missing'] }
  const bounds = sheetBounds(ws)
  const columns = bounds.columns
  const rows = bounds.rows
  let headerRow: number | null = null
  for (let r = 1; r <= Math.min(rows, 10); r++) {
    if (hasCell(ws, r, columns, /姓名/u) && hasCell(ws, r, columns, /部门/u)) { headerRow = r; break }
  }
  if (headerRow === null) return { rows: [], generalRules: [], warnings: ['standard-header-missing'] }
  const headerPart = headerRow
  let notesHeaderRow = headerRow
  // The top border of a two-row header contains main labels; subheaders sit one row below.
  if (!hasCell(ws, headerRow, columns, /住宿/u) && hasCell(ws, headerRow + 1, columns, /住宿/u)) notesHeaderRow = headerRow + 1
  const headerScan = [headerPart, notesHeaderRow]
  const headers: string[] = []
  for (let c = 1; c <= columns; c++) {
    const parts: string[] = []
    for (const r of headerScan) {
      const value = valueText(ws.getCell(r, c).value)
      if (value !== '') parts.push(value)
    }
    headers.push(compactLabel(parts.join(' ')))
  }
  const nameColumn = findColumn(headers, /姓名/u)
  const departmentColumn = findColumn(headers, /部门/u)
  const companyColumn = findColumn(headers, /公司/u)
  const accommodationColumn = findColumn(headers, /住宿/u)
  const transportColumn = findColumn(headers, /(?:^| )交通(?:$| )|市内交通/u) ?? findColumn(headers, /^交通/u)
  const mealColumn = findColumn(headers, /餐补|伙食/u)
  const residentColumn = findColumn(headers, /常驻地/u)
  let notesColumn = findColumn(headers, /备注|说明/u)
  if (nameColumn === null || departmentColumn === null) {
    return { rows: [], generalRules: [], warnings: ['standard-header-missing'] }
  }
  // Some company workbooks repeat the header cell "报销标准" over the notes column; find the widest text column as a fallback.
  if (notesColumn === null) {
    let bestColumn: number | null = null
    let bestLength = 0
    const contentStart = Math.min(headerRow + 2, rows + 1)
    for (let c = 1; c <= columns; c++) {
      if ([companyColumn, departmentColumn, nameColumn, accommodationColumn, transportColumn, mealColumn, residentColumn]
        .includes(c)) continue
      let total = 0
      for (let r = contentStart; r <= Math.min(rows, contentStart + 30); r++) total += valueText(ws.getCell(r, c).value).length
      if (total > bestLength) { bestLength = total; bestColumn = c }
    }
    notesColumn = bestLength >= 80 ? bestColumn : null
  }
  const parsedRows: TravelStandardRow[] = []
  let company = ''
  let department = ''
  const generalRules: string[] = []
  for (let r = headerPart + 1; r <= rows; r++) {
    const first = valueText(ws.getCell(r, 1).value)
    if (first.includes('补充规则')) {
      for (let rr = r; rr <= rows; rr++) {
        for (let c = 1; c <= columns; c++) {
          const value = valueText(ws.getCell(rr, c).value)
          if (value !== '' && value !== '补充规则' && value.length >= 5 && !generalRules.includes(value)) generalRules.push(value)
        }
      }
      break
    }
    if (companyColumn !== null) {
      const value = valueText(ws.getCell(r, companyColumn).value)
      if (value !== '') company = value
    }
    const dept = valueText(ws.getCell(r, departmentColumn).value)
    if (dept !== '') department = dept
    const name = valueText(ws.getCell(r, nameColumn).value)
    if (name === '' || name.includes('姓名')) continue
    if (/^补充|^说明|^注/.test(name)) continue
    const getRaw = (column: number | null): string => column === null ? '' : valueText(ws.getCell(r, column).value)
    const accommodationRaw = getRaw(accommodationColumn)
    const transportRaw = getRaw(transportColumn)
    const mealRaw = getRaw(mealColumn)
    const row: TravelStandardRow = {
      sourceRow: r,
      company: companyColumn === null ? '' : company,
      department,
      name,
      accommodation: parseHeaderNumber(accommodationRaw),
      accommodationRaw,
      transport: parseHeaderNumber(transportRaw),
      transportRaw,
      meal: parseHeaderNumber(mealRaw),
      mealRaw,
      resident: getRaw(residentColumn),
      notes: getRaw(notesColumn),
    }
    if (row.accommodation !== null || row.transport !== null || row.meal !== null || row.notes !== '') parsedRows.push(row)
  }
  const warnings: TravelExtractWarning[] = []
  if (parsedRows.length === 0) warnings.push('standard-no-rows')
  return { rows: parsedRows, generalRules, warnings }
}

function isDateLikeFromFileName(name: string): string | null {
  const match = /(20\d{2})(\d{2})(\d{2})/u.exec(name)
  if (match === null) return null
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return isoDate(year, month, day)
}

function filenameAmount(name: string): number | null {
  const stem = name.replace(/\.[^.]+$/u, '')
  const matches = [...stem.matchAll(/[_\-\s+(]((?:\d{1,7})(?:\.\d{1,2})?)\s*(元?)(?!\d)/gu)]
  const candidates = matches
    .filter(match => (match[1] ?? '').includes('.') || match[2] === '元')
    .map(match => Number(match[1]))
    .filter(value => Number.isFinite(value) && value > 0 && value < 10_000_000)
  return candidates.length === 0 ? null : candidates[candidates.length - 1] ?? null
}

function pathHas(name: string, relativePath: string, pattern: RegExp): boolean {
  return pattern.test(name) || pattern.test(relativePath)
}

function categoryFromSignals(fileName: string, relativePath: string, text: string): TravelInvoiceCategory {
  const source = `${relativePath} ${fileName} ${text.slice(0, 600)}`
  if (/通行费|通行发票|通行票据|收费公路|车辆通行费|过路费|etc/iu.test(source) && !/住宿/u.test(fileName + relativePath)) return 'toll'
  if (/停车费|停车/u.test(source)) return 'parking'
  if (/住宿|酒店|宾馆|旅馆|民宿|客房|房费/u.test(source)) return 'accommodation'
  if (/\*餐饮|餐饮服务|酒楼|饭店|餐费|香烟|酒水|日用品|办公|打印|加油/u.test(source)) return 'other'
  if (/机票|航空|铁路|高铁|火车|行程单|出租车|网约车|客运|车票|滴滴|曹操出行|高德打车/u.test(source)) return 'transport'
  return 'other'
}

/** Guess a source file kind from its original path before/after content extraction. */
export function guessFileKind(fileName: string, relativePath: string): TravelFileKind {
  if (/\.xlsx$/iu.test(fileName)) return /报销|清单/u.test(fileName) ? 'claim' : 'other'
  if (/\.pdf$/iu.test(fileName)) {
    if (/通行费|过路费|etc/iu.test(fileName + relativePath)) return 'invoice'
    if (/发票|invoice|dzfp/u.test(fileName + relativePath)) return 'invoice'
    if (/审批|approval/u.test(fileName + relativePath)) return 'approval'
    return 'other'
  }
  if (pathHas(fileName, relativePath, /支付|付款|payment/u)) return 'payment'
  if (pathHas(fileName, relativePath, /审批|approval/u)) return 'approval'
  if (/\.(?:jpe?g|png|webp)$/iu.test(fileName)) return 'unclassified'
  return 'other'
}

function looksLikeInvoiceText(text: string): boolean {
  return /发票号码|票据号码|价税合计|电子发票|发票代码/u.test(text)
    || (/通行|收费站|高速/.test(text) && /票据|缴款|合计|小写|校验码/.test(text))
}

function looksLikeTollSummary(text: string): boolean {
  return /收费公路通行费电子票据汇总单|收费公路通行费.*汇总单/u.test(text.slice(0, 600))
}

function ocrClaimText(raw: string): string {
  return raw.replace(/\s+(?=[\p{Script=Han}：:（）()])|(?<=[\p{Script=Han}：:（）()])\s+/gu, '')
}

function classifyOcrFallback(compact: string): TravelFileKind | null {
  if (/支付成功|付款成功|付款金额|扣款成功|扣款|交易成功|交易记录|交易金额|交易时间|交易场所|交易卡号|消费|余额|账单|明细详情|微信支付|支付宝|银行卡|转账|收款方|商户全称|商户单号|交易单号|订单号|实付|已支付/u.test(compact)) return 'payment'
  if (/审批|approval/iu.test(compact)) return 'approval'
  return null
}

function allCurrencyAmounts(text: string): number[] {
  const values: number[] = []
  const normalized = text.replace(/\u0000/gu, ' ')
  for (const match of normalized.matchAll(/[¥￥]\s*([0-9][0-9,]*\.[0-9]{2})/gu)) {
    const value = Number(match[1]?.replace(/,/g, '') ?? '')
    if (Number.isFinite(value) && value > 0) values.push(roundTwo(value))
  }
  // PDFs whose embedded font maps digits with visual gaps produce "¥ 13 0. 6 9".
  for (const match of normalized.matchAll(/[¥￥][ \t]?((?:\d[ \t]?){1,9}(?:[.．][ \t]?(?:\d[ \t]?){0,3})?)/gu)) {
    const compact = (match[1] ?? '').replace(/[ \t]/g, '')
    const leading = /^\d+(?:\.\d{1,2})?/u.exec(compact)?.[0]
    if (leading === undefined) continue
    const value = Number(leading)
    if (Number.isFinite(value) && value > 0 && value < 10_000_000) values.push(roundTwo(value))
  }
  return [...new Set(values)]
}

const CHINESE_AMOUNT_DIGITS: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 壹: 1, 一: 1, 贰: 2, 貳: 2, 二: 2, 叁: 3, 參: 3, 三: 3, 肆: 4, 四: 4,
  伍: 5, 五: 5, 陆: 6, 陸: 6, 六: 6, 柒: 7, 七: 7, 捌: 8, 八: 8, 玖: 9, 九: 9,
}
const CHINESE_AMOUNT_UNITS: Readonly<Record<string, number>> = {
  拾: 10, 十: 10, 佰: 100, 百: 100, 仟: 1000, 千: 1000, 萬: 10000, 万: 10000, 億: 100000000, 亿: 100000000,
}
const CHINESE_AMOUNT_CHARS = [...new Set([
  ...Object.keys(CHINESE_AMOUNT_DIGITS), ...Object.keys(CHINESE_AMOUNT_UNITS),
])].join('')
const CHINESE_AMOUNT_PATTERN = new RegExp(`([${CHINESE_AMOUNT_CHARS}]{2,})[^\\n]{0,2}整`, 'u')

function chineseCurrencyAmount(text: string): number | null {
  const match = CHINESE_AMOUNT_PATTERN.exec(text.replace(/\s+/gu, ''))
  if (match === null) return null
  const value = match[1] ?? ''
  let total = 0; let section = 0; let number = 0; let seen = false
  for (const character of value) {
    const digit = CHINESE_AMOUNT_DIGITS[character]
    if (digit !== undefined) { number = digit; seen = true; continue }
    const unit = CHINESE_AMOUNT_UNITS[character]
    if (unit === undefined) return null
    seen = true
    if (unit >= 10000) {
      total += (section + number) * unit
      section = 0
      number = 0
    } else {
      section += (number === 0 && unit === 10 ? 1 : number) * unit
      number = 0
    }
  }
  if (!seen) return null
  const amount = roundTwo(total + section + number)
  return amount > 0 && amount < 10_000_000 ? amount : null
}

function totalFromText(text: string, fileName: string, warnings: TravelExtractWarning[]): number | null {
  const written = chineseCurrencyAmount(text)
  if (written !== null) return written
  const currency = allCurrencyAmounts(text)
  if (currency.length > 0) return Math.max(...currency)
  const normalized = text.replace(/\s+/g, ' ').replace(/\u0000/gu, ' ')
  // Fiscal receipts print an unlabelled total twice; the last small-currency match usually follows 价税合计.
  for (const pattern of [
    /(?:价税合计|小写)[^0-9]{0,40}([0-9][0-9,]*\.[0-9]{2})/gu,
    /(?:价税合计|小写)[^0-9]{0,60}([0-9]+(?:\.[0-9]{1,2})?)/gu,
  ]) {
    let match: RegExpExecArray | null
    let found: number | null = null
    while ((match = pattern.exec(normalized)) !== null) {
      const value = Number(match[1]?.replace(/,/g, '') ?? '')
      if (Number.isFinite(value) && value > 0 && value < 10_000_000) found = roundTwo(value)
    }
    if (found !== null) return found
  }
  const terminal = [...normalized.matchAll(/(?<![\d.])(\d{1,7}\.\d{2})(?![\d.])/gu)]
    .map(match => Number(match[1]))
    .filter(value => value > 0 && value < 10_000_000)
  if (terminal.length > 0) return Math.max(...terminal)
  const fromName = filenameAmount(fileName)
  if (fromName !== null) {
    warnings.push('filename-amount-used')
    return roundTwo(fromName)
  }
  return null
}

function invoiceNumberFrom(text: string, fileName: string): string | null {
  const filenameMatch = /(?:dzfp|invoice)[_-]?(\d{20}|\d{8})/iu.exec(fileName)
  if (filenameMatch?.[1] !== undefined) return filenameMatch[1]
  const normalized = text.replace(/\s+/g, ' ').replace(/\u0000/gu, ' ')
  const spaced = [...normalized.matchAll(/(?<!\d)((?:\d[ \u0000]*){20})(?!\d)/gu)]
  if (spaced.length > 0) {
    const candidate = spaced.map(match => (match[1] ?? '').replace(/[^0-9]/gu, '')).find(value => value.length === 20)
    if (candidate !== undefined) return candidate
  }
  const paired = /(\d{10,12})[\s|｜]+(\d{8})(?!\d)/u.exec(normalized)
  if (paired?.[1] !== undefined && paired[2] !== undefined) return `${paired[1]}-${paired[2]}`
  const labeled = /发票号码[\s\S]{0,80}?(\d{8,20})(?!\d)/u.exec(normalized)
  if (labeled?.[1] !== undefined && (labeled[1].length === 20 || labeled[1].length === 8)) return labeled[1]
  const plain = [...text.matchAll(/(?<!\d)(\d{20})(?!\d)/gu)][0]?.[1]
  return plain ?? null
}

function invoiceDateFrom(text: string, fileName: string): string | null {
  const chinese = /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/u.exec(text)
  if (chinese?.[1] !== undefined && chinese[2] !== undefined && chinese[3] !== undefined) {
    return isoDate(Number(chinese[1]), Number(chinese[2]), Number(chinese[3]))
  }
  const spaced = /([0-9](?: ?[0-9]){3})\s*年\s*(\d(?: ?\d)?)\s*月\s*(\d(?: ?\d)?)\s*日/u.exec(text)
  if (spaced?.[1] !== undefined && spaced[2] !== undefined && spaced[3] !== undefined) {
    const year = Number(spaced[1].replace(/ /g, ''))
    const month = Number(spaced[2].replace(/ /g, ''))
    const day = Number(spaced[3].replace(/ /g, ''))
    if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) return isoDate(year, month, day)
  }
  const numeric = /(20\d{2})[-/](\d{1,2})[-/](\d{1,2})/u.exec(text)
  if (numeric?.[1] !== undefined && numeric[2] !== undefined && numeric[3] !== undefined) {
    return isoDate(Number(numeric[1]), Number(numeric[2]), Number(numeric[3]))
  }
  return isDateLikeFromFileName(fileName)
}

/**
 * Parse one page of invoice text into a record. Exported for same-package parser tests and reuse by PDF extraction.
 * @param text - extracted PDF page text.
 * @param fileName - original file name used for fallback numbers and category hints.
 * @param relativePath - folder-relative path used for category hints.
 * @param fileId - owning source file id.
 * @param page - 1-based page number.
 * @param warnings - warning collector.
 * @returns the parsed invoice record, or null when the page has no usable invoice facts.
 */
export function parseInvoicePage(
  text: string, fileName: string, relativePath: string, fileId: string, page: number, warnings: TravelExtractWarning[],
): TravelInvoiceRecord | null {
  if (!looksLikeInvoiceText(text)) return null
  const localWarnings: TravelExtractWarning[] = []
  const total = totalFromText(text, fileName, localWarnings)
  for (const warning of localWarnings) if (!warnings.includes(warning)) warnings.push(warning)
  const invoiceNo = invoiceNumberFrom(text, fileName)
  const invoiceDate = invoiceDateFrom(text, fileName)
  if (total === null && invoiceNo === null) return null
  const category = categoryFromSignals(fileName, relativePath, text)
  return {
    id: `${fileId}:${page}`, fileId, fileName, page,
    invoiceNo, invoiceDate,
    total, category, source: total === null ? 'pdf-text' : (allCurrencyAmounts(text).length > 0 ? 'pdf-text' : 'filename'),
    note: total === null ? 'amount-not-recognized' : '',
  }
}

/**
 * Extract invoice facts from every readable page of a PDF, preserving source page numbers.
 * Toll summary documents are recognized as a separate evidence kind and do not become duplicate invoices.
 * @param bytes - PDF bytes.
 * @param fileId - owning source file id.
 * @param fileName - original file name.
 * @param relativePath - original folder-relative path used for category hints.
 * @returns classified kind, extracted invoices, and warnings.
 */
function pdfClaimCategory(token: string): keyof TravelClaimAmounts | null {
  const label = token.replace(/[：:]+$/gu, '').replace(/[（(][^）)]*[）)]/gu, '')
  if (label === '' || label.length > 20 || /发票|合计|总额|备注|说明|日期|标准|张数|人数/u.test(label)) return null
  if (label === '其他费用' || label === '其他票据' || label === '其他') return 'other'
  return classifyClaimField(label)
}

function pdfClaimNumber(token: string): number | null {
  const raw = token.replace(/^[¥￥]/u, '').replace(/元$/u, '').replace(/[,，]/gu, '')
  if (!/^\d+(?:\.\d+)?$/u.test(raw)) return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 && value <= 100_000_000 ? roundTwo(value) : null
}

function pdfClaimPurpose(line: string): string {
  const match = /出差事由\s*[:：]\s*([^\n]+)/u.exec(line)
  if (match === null) return ''
  return (match[1] ?? '').split(/\s{2,}/u)[0]
    ?.replace(/\s+(?:报销日期|部门|报销人)\s*[:：].*$/u, '').trim().slice(0, 200) ?? ''
}

/**
 * Parse a reimbursement claim whose workbook was printed to PDF text.
 * Totals and labelled summary rows are used only when all found categories reconcile to the printed total;
 * otherwise the total is kept and the categories stay for manual entry instead of producing a false hard failure.
 * @param pageTexts - extracted text for each PDF page, in page order.
 * @param fileName - original PDF name recorded as claim provenance.
 * @returns parsed claim facts, or null when the text is not a reimbursement claim.
 */
export function parseClaimFromPdfText(pageTexts: readonly string[], fileName: string): TravelClaimParse | null {
  const pages = pageTexts.map(text => text.replace(/\r/gu, ''))
  const flatPages = pages.map(text => text.replace(/\s+/gu, ''))
  const flat = flatPages.join('')
  const heading = /差旅费报销|费用报销单|报销申请单/u.test(flat)
  const printedTotal = /报销(?:共计|合计|总额)/u.test(flat)
  if (!heading && !printedTotal) return null
  if (!/(?:过路费|通行费|住宿|油补|车补|餐补|市内交通|车船票|交通费)/u.test(flat)) return null
  const warnings: TravelExtractWarning[] = []
  let evidence: { -readonly [K in keyof TravelClaimEvidence]: string } = {}
  const amounts = emptyAmounts()
  let applicant = ''; let department = ''; let purpose = ''
  let periodStart = ''; let periodEnd = ''; let total: number | null = null; let km: number | null = null
  const period = parsePeriod(flat)
  if (period !== null) { periodStart = period.start; periodEnd = period.end }
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex] ?? ''
    const flatPage = flatPages[pageIndex] ?? ''
    if (total === null) {
      const match = /报销(?:共计|合计|总额)\s*[:：]?\s*[¥￥]?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/u.exec(flatPage)
      if (match !== null) {
        const value = Number((match[1] ?? '').replace(/,/gu, ''))
        if (Number.isFinite(value)) { total = roundTwo(value); evidence.total = `PDF 第${pageIndex + 1}页` }
      }
    }
    for (const rawLine of page.split(/\r?\n/u)) {
      if (applicant === '') applicant = personFromText(rawLine)
      if (department === '') department = departmentFromText(rawLine)
      if (purpose === '') purpose = pdfClaimPurpose(rawLine)
      const tokens = rawLine.split(/\s+/u).map(token => token.trim()).filter(token => token !== '')
      for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index] ?? ''
        if (/[0-9]/u.test(token)) continue
        const category = pdfClaimCategory(token)
        if (category === null) continue
        let value: number | null = null
        for (let next = index + 1; next < Math.min(tokens.length, index + 5); next++) {
          const candidateToken = tokens[next] ?? ''
          if (pdfClaimCategory(candidateToken) !== null) break
          const candidate = pdfClaimNumber(candidateToken)
          if (candidate !== null) { value = candidate; break }
        }
        if (value === null || amounts[category] !== null) continue
        amounts[category] = value
        evidence[category] = `PDF 第${pageIndex + 1}页`
      }
    }
  }
  const kmMatch = /(?:实际公里|实际里程|行驶里程|里程合计)\s*[:：]?\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:km|公里)?/iu.exec(flat)
  if (kmMatch !== null) { const value = Number((kmMatch[1] ?? '').replace(/,/gu, '')); if (Number.isFinite(value)) km = roundTwo(value) }
  if (total === null) warnings.push('claim-total-missing')
  if (amounts.other === null) amounts.other = 0
  const hasAmounts = (Object.entries(amounts) as Array<[keyof TravelClaimAmounts, number | null]>)
    .some(([key, value]) => value !== null && (key !== 'other' || value !== 0))
  if (!hasAmounts) warnings.push('claim-items-missing')
  const componentSum = roundTwo((Object.entries(amounts) as Array<[keyof TravelClaimAmounts, number | null]>)
    .reduce((sum, [, value]) => sum + (value ?? 0), 0))
  if (total !== null && hasAmounts && Math.abs(total - componentSum) > TRAVEL_AUDIT_RULES.claimSumTolerance) {
    for (const key of ['oilSubsidy', 'carAllowance', 'accommodation', 'toll', 'meal', 'transportSubsidy', 'transportTickets', 'parking', 'other'] as const) {
      amounts[key] = null
    }
    evidence = {}
    warnings.push('claim-amounts-partial')
  }
  if (km === null) warnings.push('claim-km-missing')
  if (applicant === '') warnings.push('claim-sheet-missing')
  const hasAmountRows = hasAmounts && !warnings.includes('claim-amounts-partial')
  const hasClaimIdentity = applicant !== '' && periodStart !== '' && periodEnd !== '' && total !== null
  if (!hasAmountRows && !hasClaimIdentity) return null
  return {
    fileName, sheetName: 'pdf-text', applicant, department, purpose, periodStart, periodEnd, amounts, total, km,
    tollLineTotal: null, evidence, warnings: [...new Set(warnings)],
  }
}

export async function extractPdfEvidence(
  bytes: Uint8Array, fileId: string, fileName: string, relativePath: string,
): Promise<{
  kind: TravelFileKind
  invoices: TravelInvoiceRecord[]
  warnings: TravelExtractWarning[]
  summaryTotal?: number | null
  claim?: TravelClaimParse
}> {
  const warnings: TravelExtractWarning[] = []
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  let task: ReturnType<typeof pdfjs.getDocument> | null = null
  try {
    const data = new Uint8Array(bytes.byteLength)
    data.set(bytes)
    task = pdfjs.getDocument({
      data, useWorkerFetch: false, verbosity: 0,
      cMapUrl: pdfjsCMapUrl, cMapPacked: true, standardFontDataUrl: pdfjsStandardFontDataUrl,
    })
    const doc = await task.promise
    const pages = Math.min(doc.numPages, MAX_PDF_PAGES)
    const pageTexts: string[] = []
    for (let pageNumber = 1; pageNumber <= pages; pageNumber++) {
      const page = await doc.getPage(pageNumber)
      const content = await page.getTextContent()
      const parts: string[] = []
      for (const item of content.items) {
        if ('str' in item) parts.push(item.str + (item.hasEOL ? '\n' : ' '))
      }
      pageTexts.push(parts.join('').trim())
    }
    if (pageTexts[0] !== undefined && looksLikeTollSummary(pageTexts[0])) {
      const summaryText = pageTexts.slice(0, 2).join('\n')
      const summaryMatch = /交易金额\s*[¥￥]\s*([0-9,]+(?:\.\d{1,2})?)/u.exec(summaryText)
        ?? /(?:共[^ ¥￥]{0,12})?[¥￥]\s*([0-9][0-9,]*\.\d{2})/gu.exec(summaryText)
      let summaryTotal: number | null = null
      if (summaryMatch?.[1] !== undefined) {
        const value = Number(summaryMatch[1].replace(/,/g, ''))
        if (Number.isFinite(value) && value > 0) summaryTotal = roundTwo(value)
      }
      if (summaryTotal === null) {
        const amounts = allCurrencyAmounts(summaryText)
        if (amounts.length > 0) summaryTotal = Math.max(...amounts)
      }
      return { kind: 'toll-summary', invoices: [], warnings, summaryTotal }
    }
    const ocrPages = new Set<number>()
    const invoices: TravelInvoiceRecord[] = []
    let claimParse = parseClaimFromPdfText(pageTexts, fileName)
    const parseTextInvoices = (): boolean => {
      let sawInvoiceText = false
      for (let index = 0; index < pageTexts.length; index++) {
        const rawText = pageTexts[index] ?? ''
        const text = ocrPages.has(index) ? rawText.replace(/\s+/gu, '') : rawText
        if (looksLikeInvoiceText(text)) sawInvoiceText = true
        const invoice = parseInvoicePage(text, fileName, relativePath, fileId, index + 1, warnings)
        if (invoice !== null) invoices.push(ocrPages.has(index) ? { ...invoice, source: 'image-ocr' } : invoice)
      }
      return sawInvoiceText
    }
    let sawInvoiceText = parseTextInvoices()
    // Textless or garbled short invoices: rasterize with LibreOffice and OCR only when the text layer produced
    // no invoice or claim at all. Mixed PDFs that already yield readable invoices keep their current handling.
    if (invoices.every(invoice => invoice.total === null) && claimParse === null
      && pageTexts.length > 0 && pageTexts.length <= 20 && process.platform === 'win32') {
      const recognized = await ocrPdfPageImages(bytes, pageTexts.map((_, index) => index))
      for (const [index, text] of recognized) { pageTexts[index] = text; ocrPages.add(index) }
      if (recognized.size > 0) {
        invoices.length = 0
        const claimPages = pageTexts.map((text, index) => ocrPages.has(index) ? ocrClaimText(text) : text)
        claimParse = parseClaimFromPdfText(claimPages, fileName)
        sawInvoiceText = parseTextInvoices()
      }
    }
    if (pageTexts.length === 0 || pageTexts.every(text => text.trim() === '')) warnings.push('pdf-text-empty')
    const combinedWarnings = claimParse === null ? warnings : [...new Set([...warnings, ...claimParse.warnings])]
    if (invoices.length > 0) {
      return { kind: 'invoice', invoices, warnings: combinedWarnings, ...(claimParse === null ? {} : { claim: claimParse }) }
    }
    if (claimParse !== null) return { kind: 'claim', invoices: [], warnings: combinedWarnings, claim: claimParse }
    let kind = guessFileKind(fileName, relativePath)
    if (ocrPages.size > 0) {
      const kinds = [...ocrPages].map(index => classifyOcrFallback((pageTexts[index] ?? '').replace(/\s+/gu, '')))
      const first = kinds[0] ?? null
      if (first !== null && kinds.every(item => item === first)) kind = first
    }
    if (sawInvoiceText) warnings.push('pdf-text-empty')
    if (invoices.length === 0 && kind === 'invoice') warnings.push('pdf-text-empty')
    return { kind, invoices: [], warnings }
  } catch {
    warnings.push('pdf-unreadable')
    const kind = guessFileKind(fileName, relativePath)
    return { kind: kind === 'other' ? 'other' : 'invoice', invoices: [], warnings }
  } finally {
    if (task !== null) {
      try { await task.destroy() } catch { /* the PDF worker may already be closed after a read error */ }
    }
  }
}

/**
 * Recognize and classify a screenshot image, reusing persisted OCR text on later extractions.
 * Invoice text is parsed into the same records as PDF invoices; payment screenshots become payment evidence.
 * @param bytes - original image bytes.
 * @param fileId - owning file id.
 * @param fileName - original file name.
 * @param relativePath - original folder-relative path used for category hints.
 * @param cachedText - previously recognized OCR text, when present.
 * @returns classified kind, parsed invoice/claim facts, warnings, and the OCR text.
 */
export async function extractImageEvidence(
  bytes: Uint8Array, fileId: string, fileName: string, relativePath: string, cachedText?: string,
): Promise<{
  kind: TravelFileKind
  invoices: TravelInvoiceRecord[]
  warnings: TravelExtractWarning[]
  claim: TravelClaimParse | null
  ocrText: string
}> {
  const fallbackKind = guessFileKind(fileName, relativePath)
  const rawText = cachedText ?? await recognizeImageText(bytes, fileName)
  const ocrText = rawText.replace(/\s+/gu, ' ').trim().slice(0, 4000)
  if (ocrText === '') return { kind: fallbackKind, invoices: [], warnings: [], claim: null, ocrText: '' }
  const compact = ocrText.replace(/\s+/gu, '')
  const claim = parseClaimFromPdfText([ocrClaimText(ocrText)], fileName)
  if (claim !== null) {
    return { kind: 'claim', invoices: [], warnings: [...claim.warnings], claim, ocrText }
  }
  const warnings: TravelExtractWarning[] = []
  const invoice = parseInvoicePage(compact, fileName, relativePath, fileId, 1, warnings)
  if (invoice !== null) {
    return { kind: 'invoice', invoices: [{ ...invoice, source: 'image-ocr' }], warnings, claim: null, ocrText }
  }
  const classified = classifyOcrFallback(compact)
  if (classified !== null) return { kind: classified, invoices: [], warnings: [], claim: null, ocrText }
  return { kind: fallbackKind, invoices: [], warnings: [], claim: null, ocrText }
}
