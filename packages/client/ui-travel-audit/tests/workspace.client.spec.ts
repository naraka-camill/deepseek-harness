// @vitest-environment node
/** Workspace directory selection, classified attachment mirroring, original opening, and the Excel batch summary. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { afterEach, expect, it } from 'vitest'
import type { TravelBatchItemView, TravelBatchState } from '../src/shared.ts'
import { runTravelAudit } from '../src/host/engine.ts'
import { TravelAuditStore } from '../src/host/store.ts'
import { TravelWorkspaceError, TravelWorkspaceService, workspaceFileFolder } from '../src/host/workspace.ts'
import { claimWorkbookBytes, standardWorkbookBytes } from './fixtures.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('files classified originals under the chosen workspace and writes a styled Excel summary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-travel-workspace-'))
  roots.push(root)
  const store = new TravelAuditStore(root)
  await store.setStandard('standards.xlsx', await standardWorkbookBytes())
  const created = store.createCase({ name: '测试公司 · 张三提交的差旅费报销' })
  const claimBytes = await claimWorkbookBytes()
  const added = await store.addFile(created.case.id, { name: 'claim.xlsx', bytes: claimBytes })
  const workspaceDir = join(root, 'selected-workspace')
  const workspace = new TravelWorkspaceService(store, root)

  expect(workspace.getStatus()).toMatchObject({ directory: null, exists: false })
  expect(workspace.setDirectory(workspaceDir)).toMatchObject({ directory: workspaceDir, exists: true })
  expect(workspace.getStatus().directory).toBe(workspaceDir)

  const original = added.detail
  const exported = workspace.exportCase(original)
  const claim = exported.detail.case.files.find(file => file.kind === 'claim')
  expect(claim?.workspacePath).toBeDefined()
  expect(claim?.workspacePath).toContain(join('差旅报销审核', '附件', '2026-11', '测试公司'))
  expect(claim?.workspacePath).toContain(join('01-报销单', 'claim.xlsx'))
  expect(existsSync(claim?.workspacePath ?? '')).toBe(true)
  expect(exported.fileCount).toBe(1)
  expect(workspace.readWorkspaceFile(exported.detail.case.id, claim?.id ?? '')?.bytes.equals(claimBytes)).toBe(true)
  expect(workspace.getStatus().summaryPath).toBeNull()

  const standard = store.getStandard()
  const run = runTravelAudit(exported.detail.case, standard, 'run-workspace', '2026-12-22T08:00:00.000Z')
  const item: TravelBatchItemView = {
    connectorId: 'demo', connectorLabel: '测试公司', instanceId: 'inst-1', title: '张三提交的差旅费报销',
    applicant: '张三', department: '华东', periodStart: '2026-11-01', periodEnd: '2026-11-30',
    claimedTotal: run.claimedTotal, stage: 'done', caseId: exported.detail.case.id, conclusion: run.conclusion,
    estimatedAdjustment: run.estimatedAdjustment, estimatedPayable: run.estimatedPayable,
    link: 'https://applink.dingtalk.com/approval/detail?instanceId=inst-1', findings: run.findings,
    files: exported.detail.case.files, invoiceSummary: run.invoiceSummary, attendance: null, warnings: [],
    error: null, runCreated: true,
  }
  const state: TravelBatchState = {
    id: 'batch-workspace', trigger: 'manual', connectorId: null, phase: 'done',
    startedAt: '2026-12-22T08:00:00.000Z', finishedAt: '2026-12-22T08:00:01.000Z',
    total: 1, completed: 1, items: [item], error: null, summaryPath: null, summaryError: null,
  }
  const summary = await workspace.writeBatchSummary(state)
  expect(summary).toBe(join(workspaceDir, '差旅报销审核', '差旅报销审核汇总.xlsx'))
  expect(existsSync(summary)).toBe(true)
  expect(workspace.getStatus().summaryPath).toBe(summary)
  expect(workspace.readSummary()?.bytes.length).toBeGreaterThan(1000)

  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(summary)
  const sheet = workbook.getWorksheet('审核汇总')
  expect(sheet).toBeDefined()
  expect(sheet?.getCell(1, 12).value).toBe('不通过点')
  expect(sheet?.getCell(2, 4).value).toBe('张三')
  expect(sheet?.getCell(2, 20).value).toEqual(expect.stringContaining('差旅报销审核'))
  expect(sheet?.getCell(2, 19).value).toMatchObject({ text: '打开审批' })
  expect(workbook.getWorksheet('批次概览')?.getCell('B9').value).toBeTypeOf('number')
  expect(workbook.getWorksheet('批次概览')?.getCell('B4').value).toBe(1)
})

it('labels invoice files by their parsed category and rejects a relative workspace path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-travel-workspace-label-'))
  roots.push(root)
  const store = new TravelAuditStore(root)
  const created = store.createCase({ name: 'Label test' })
  const detail = store.getCase(created.case.id)
  if (detail === undefined) throw new Error('case was not created')
  const file = {
    id: 'file-a', name: 'hotel.pdf', relativePath: 'hotel.pdf', size: 1, sha256: 'a'.repeat(64),
    addedAt: '2026-12-22T08:00:00.000Z', kind: 'invoice' as const,
  }
  const withCategory = {
    ...detail,
    case: {
      ...detail.case, files: [file],
      invoices: [{
        id: 'inv-a', fileId: 'file-a', fileName: 'hotel.pdf', page: 1, invoiceNo: null,
        invoiceDate: null, total: 100, category: 'accommodation' as const, source: 'filename' as const, note: '',
      }],
    },
  }
  expect(workspaceFileFolder(withCategory, file)).toBe('03-住宿发票')
  expect(workspaceFileFolder(detail, file)).toBe('12-待识别票据')
  const workspace = new TravelWorkspaceService(store, root)
  expect(() => workspace.setDirectory('relative/path')).toThrow(TravelWorkspaceError)
  expect(() => workspace.setDirectory('relative/path')).toThrow('invalid-workspace-directory')
})
