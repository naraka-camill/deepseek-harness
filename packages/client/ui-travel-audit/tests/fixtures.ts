/** Synthetic workbook fixtures for parser, store, and deterministic audit tests. */
import ExcelJS from 'exceljs'

async function bytesOf(workbook: ExcelJS.Workbook): Promise<Uint8Array> {
  const buffer = await workbook.xlsx.writeBuffer()
  return new Uint8Array(buffer)
}

/**
 * Build a small standards workbook with a two-row header and one fill-down department.
 * @returns XLSX bytes.
 */
export async function standardWorkbookBytes(): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook()
  const ws = workbook.addWorksheet('报销标准')
  ws.getCell('A1').value = '公司'
  ws.getCell('B1').value = '部门'
  ws.getCell('C1').value = '姓名'
  ws.getCell('D1').value = '报销标准'
  ws.getCell('G1').value = '常驻地'
  ws.getCell('H1').value = '其他备注'
  ws.getCell('D2').value = '住宿'
  ws.getCell('E2').value = '交通'
  ws.getCell('F2').value = '餐补'
  ws.getCell('A3').value = '三荣'
  ws.getCell('B3').value = '销售一部'
  ws.getCell('C3').value = '张三'
  ws.getCell('D3').value = 200
  ws.getCell('E3').value = 0
  ws.getCell('F3').value = 30
  ws.getCell('G3').value = '武义'
  ws.getCell('H3').value = '油补0.5元/公里 车补500元/月 月报销不超过7000元'
  ws.getCell('C4').value = '李四'
  ws.getCell('D4').value = 120
  ws.getCell('E4').value = 0
  ws.getCell('F4').value = 30
  ws.getCell('G4').value = '苏州'
  ws.getCell('H4').value = '车补低于1500公里不补贴，1500-2000公里补贴500，每增加500公里+补150元'
  ws.getCell('A5').value = '补充规则'
  ws.getCell('E5').value = '住宿发票须有付款截图'
  ws.getCell('F5').value = '通行费报销金额不得超过发票金额'
  return bytesOf(workbook)
}

/**
 * Build a synthetic claim workbook with toll rows, oil notes, car allowance, accommodation, and a total.
 * @returns XLSX bytes.
 */
export async function claimWorkbookBytes(): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook()
  const ws = workbook.addWorksheet('差旅费样版23.3.25')
  ws.getCell('A1').value = '2026年11月 1日- 11月 30日差旅费报销清单'
  ws.getCell('A2').value = '部门：华东'
  ws.getCell('F2').value = '出差事由：合同，回款，安装'
  ws.getCell('A3').value = '日期'
  ws.getCell('A4').value = '出发地点'
  ws.getCell('D4').value = '交通工具'
  ws.getCell('E4').value = '票据张数（张）'
  ws.getCell('F4').value = '车船票费用（元）价税合计'
  ws.getCell('J4').value = '吃住补贴'
  ws.getCell('K4').value = '过路费'
  ws.getCell('L4').value = '其他费用'
  ws.getCell('A5').value = '11月2号'
  ws.getCell('B5').value = '甲'
  ws.getCell('C5').value = '乙'
  ws.getCell('D5').value = '高速'
  ws.getCell('E5').value = 1
  ws.getCell('K5').value = 100
  ws.getCell('A6').value = '11月3号'
  ws.getCell('B6').value = '乙'
  ws.getCell('C6').value = '丙'
  ws.getCell('D6').value = '高速'
  ws.getCell('E6').value = 1
  ws.getCell('K6').value = 50
  ws.getCell('A7').value = '合计'
  ws.getCell('K7').value = 150
  ws.getCell('B8').value = '油补'
  ws.getCell('L8').value = 3329
  ws.getCell('D9').value = '过路费'
  ws.getCell('L9').value = 150
  ws.getCell('A10').value = '10月车补助'
  ws.getCell('M10').value = 500
  ws.getCell('B11').value = '住宿'
  ws.getCell('L11').value = 1797.83
  ws.getCell('A13').value = '报销共计：'
  ws.getCell('B13').value = 5776.83
  ws.getCell('A14').value = '1'
  ws.getCell('B14').value = '油补：开始1，结束6660公里；实际公里6658km'
  ws.getCell('K15').value = '报销人：张三15851406003'
  return bytesOf(workbook)
}
