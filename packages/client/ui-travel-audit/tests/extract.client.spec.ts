// @vitest-environment node
/** Deterministic workbook, standard, and invoice-text extraction. */
import { expect, it } from 'vitest'
import type { TravelExtractWarning } from '../src/domain.ts'
import { standardFlags } from '../src/domain.ts'
import { parseInvoicePage, parseTravelClaimWorkbook, parseTravelStandardWorkbook } from '../src/host/extract.ts'
import { claimWorkbookBytes, standardWorkbookBytes } from './fixtures.ts'

it('reads employee rows by header text, fills merged departments, and parses fixed/conditional note flags', async () => {
  const parsed = await parseTravelStandardWorkbook(await standardWorkbookBytes())
  expect(parsed.warnings).toEqual([])
  expect(parsed.rows).toHaveLength(2)
  const zhang = parsed.rows.find(row => row.name === '张三')
  expect(zhang).toMatchObject({
    sourceRow: 3, company: '三荣', department: '销售一部', accommodation: 200, transport: 0,
    meal: 30, resident: '武义',
  })
  const wang = parsed.rows.find(row => row.name === '李四')
  expect(wang?.sourceRow).toBe(4)
  expect(wang?.department).toBe('销售一部')
  expect(standardFlags(zhang ?? null)).toMatchObject({
    oilRatePerKm: 0.5, carAllowanceMonthly: 500, ladderCarAllowance: false, monthlyCap: 7000,
    hasAccommodationSurcharge: false,
  })
  expect(standardFlags(wang ?? null)).toMatchObject({
    carAllowanceMonthly: null, ladderCarAllowance: true,
  })
  expect(parsed.generalRules.join(' ')).toContain('住宿发票须有付款截图')
})

it('parses claim header metadata, categories, detail totals, kilometres, and evidence cells', async () => {
  const parsed = await parseTravelClaimWorkbook(await claimWorkbookBytes(), 'claim.xlsx')
  expect(parsed).not.toBeNull()
  expect(parsed).toMatchObject({
    applicant: '张三', department: '华东', purpose: '合同，回款，安装',
    periodStart: '2026-11-01', periodEnd: '2026-11-30', total: 5776.83, km: 6658, tollLineTotal: 150,
  })
  expect(parsed?.amounts).toEqual({
    oilSubsidy: 3329, carAllowance: 500, accommodation: 1797.83, toll: 150,
    meal: null, transportSubsidy: null, transportTickets: null, parking: null, other: 0,
  })
  expect(parsed?.warnings).toEqual([])
  expect(parsed?.evidence.total).toBe('B13')
  expect(parsed?.evidence.tollLineTotal).toBe('K5:K6')
  expect(parsed?.evidence.oilSubsidy).toBe('L8')
  expect(parsed?.evidence.km).toBe('B14')
})

it('extracts a normal digital invoice number, date, amount, and category from Chinese invoice text', () => {
  const warnings: TravelExtractWarning[] = []
  const record = parseInvoicePage([
    '电子发票（普通发票） 发票号码： 26327000001911368675 开票日期： 2026年11月08日',
    '价税合计（大写）柒拾肆元整（小写）¥74.00',
    '*生产生活服务*通行费 一型客车 1 74.00 74.00',
  ].join('\n'), 'toll-74.pdf', 'pdf/toll-74.pdf', 'file-1', 1, warnings)
  expect(record).toMatchObject({
    invoiceNo: '26327000001911368675', invoiceDate: '2026-11-08', total: 74,
    category: 'toll', source: 'pdf-text', page: 1, id: 'file-1:1',
  })
  expect(warnings).toEqual([])
})

it('recovers gapped digits from a hotel invoice and falls back to filename amount only when needed', () => {
  const warnings: TravelExtractWarning[] = []
  const spaced = parseInvoicePage([
    '发票号码：',
    '2 6 9 3 2 0000019 3 575552 1',
    '2 02 6 年 11月 19 日',
    '¥ 13 0. 6 9   ¥ 1. 3 1',
    '壹佰 叁拾贰圆整   ¥ 13 2 . 00',
    '* 生产生活服务* 住宿服务',
  ].join('\n'), 'hotel.pdf', '住宿发票/hotel.pdf', 'file-2', 1, warnings)
  expect(spaced).toMatchObject({
    invoiceNo: '26932000001935755521', invoiceDate: '2026-11-19', total: 132, category: 'accommodation',
  })
  const fallbackWarnings: TravelExtractWarning[] = []
  const fallback = parseInvoicePage(
    '电子发票 发票号码： 12345678901234567890 价税合计（大写）金额无法识别',
    '酒店-188.50.pdf', '住宿发票/酒店-188.50.pdf', 'file-3', 1, fallbackWarnings,
  )
  expect(fallback?.total).toBe(188.5)
  expect(fallback?.source).toBe('filename')
  expect(fallbackWarnings).toContain('filename-amount-used')
  expect(fallback?.invoiceNo).toBe('12345678901234567890')
})
