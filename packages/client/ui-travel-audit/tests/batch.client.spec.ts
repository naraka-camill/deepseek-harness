// @vitest-environment node
/** Queue batch: only RUNNING approvals, per-item error isolation, attendance fill, and idempotent audit runs. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { TravelCaseDetail } from '../src/domain.ts'
import { TravelBatchService, type TravelBatchConnectorSource } from '../src/host/batch.ts'
import { TravelConnectorError } from '../src/host/connectors.ts'
import { TravelAuditStore } from '../src/host/store.ts'
import type { TravelAttendanceSummaryView, TravelDingTalkApprovalView } from '../src/shared.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function approval(instanceId: string, status: string): TravelDingTalkApprovalView {
  return {
    connectorId: 'demo', connectorLabel: 'Demo company', instanceId, title: `Approval ${instanceId}`,
    applicant: '张三', department: '销售一部', purpose: '客户回访', periodStart: '2026-11-01', periodEnd: '2026-11-30',
    claimedTotal: 100, status, createdAt: '2026-12-01T00:00:00.000Z', link: null, attachmentCount: 0, importedCaseId: null,
  }
}

it('batch-audits only RUNNING approvals, isolates failures, fills attendance once, and skips unchanged reruns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-travel-batch-'))
  roots.push(root)
  const store = new TravelAuditStore(root)
  const approvals = [approval('inst-a', 'RUNNING'), approval('inst-b', 'RUNNING'), approval('inst-c', 'COMPLETED')]
  const imported = new Map<string, string>()
  let importCalls = 0
  let syncCalls = 0
  const connectors: TravelBatchConnectorSource = {
    async listDingTalkApprovals() {
      return approvals.map(item => ({ ...item, importedCaseId: imported.get(item.instanceId) ?? null }))
    },
    async importDingTalkApproval(_connectorId, instanceId) {
      importCalls += 1
      if (instanceId === 'inst-b') throw new TravelConnectorError('connector-request-failed', 'stub import failure')
      const detail = store.createCase({ name: `Imported ${instanceId}`, applicant: '张三' })
      imported.set(instanceId, detail.case.id)
      return { created: true, detail, attachmentCount: 0, importedFiles: 0, skippedFiles: 0, extractedArchives: 0, warnings: [] }
    },
    async syncAttendance(caseId): Promise<{ detail: TravelCaseDetail; attendance: Awaited<ReturnType<TravelBatchConnectorSource['syncAttendance']>>['attendance'] }> {
      syncCalls += 1
      const attendance: TravelAttendanceSummaryView = {
        employee: '张三', start: '2026-11-01', end: '2026-11-30', validDays: 20, missingDays: 1,
        missingDates: ['2026-11-02'], leaveCount: 0, travelCount: 0, checkedAt: new Date().toISOString(),
      }
      return { detail: store.setAttendance(caseId, attendance), attendance }
    },
  }
  const batch = new TravelBatchService(store, connectors)
  batch.start('manual')
  const first = await batch.waitForIdle()
  expect(first?.phase).toBe('done')
  expect(first).toMatchObject({ total: 2, completed: 2 })
  const a = first?.items.find(item => item.instanceId === 'inst-a')
  const b = first?.items.find(item => item.instanceId === 'inst-b')
  expect(a).toMatchObject({ stage: 'done', runCreated: true, error: null })
  expect(a?.attendance).toMatchObject({ validDays: 20, missingDays: 1, missingDates: ['2026-11-02'] })
  expect(a?.conclusion).not.toBeNull()
  expect(a?.caseId).not.toBeNull()
  expect(b).toMatchObject({ stage: 'failed', error: 'connector-request-failed', caseId: null })
  expect(first?.items.some(item => item.instanceId === 'inst-c')).toBe(false)
  expect(syncCalls).toBe(1)
  expect(importCalls).toBe(2)
  expect(store.listRuns(a?.caseId ?? '')).toHaveLength(1)
  expect(store.getCase(a?.caseId ?? '')?.case.attendance?.validDays).toBe(20)
  expect(store.getCase(a?.caseId ?? '')?.case.manual.missingAttendanceDays).toBeUndefined()

  batch.start('auto')
  const second = await batch.waitForIdle()
  expect(second?.phase).toBe('done')
  const again = second?.items.find(item => item.instanceId === 'inst-a')
  expect(again).toMatchObject({ stage: 'done', runCreated: false })
  expect(again?.attendance?.validDays).toBe(20)
  expect(again?.conclusion).toBe(a?.conclusion)
  expect(store.listRuns(a?.caseId ?? '')).toHaveLength(1)
  expect(syncCalls).toBe(1)
  expect(importCalls).toBe(3)
})
it('limits a batch to the selected DingTalk company and restores all companies on demand', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-travel-batch-scope-'))
  roots.push(root)
  const store = new TravelAuditStore(root)
  const listed = [
    { ...approval('one-a', 'RUNNING'), connectorId: 'one', connectorLabel: 'One company' },
    { ...approval('two-a', 'RUNNING'), connectorId: 'two', connectorLabel: 'Two company' },
  ]
  const imports: string[] = []
  const importedCases = new Map<string, string>()
  const connectors: TravelBatchConnectorSource = {
    async listDingTalkApprovals() {
      return listed.map(item => ({ ...item, importedCaseId: importedCases.get(item.instanceId) ?? null }))
    },
    async importDingTalkApproval(_connectorId, instanceId) {
      imports.push(instanceId)
      const detail = store.createCase({ name: `Imported ${instanceId}`, applicant: '张三' })
      importedCases.set(instanceId, detail.case.id)
      return { created: true, detail, attachmentCount: 0, importedFiles: 0, skippedFiles: 0, extractedArchives: 0, warnings: [] }
    },
    async syncAttendance(caseId): Promise<{ detail: TravelCaseDetail; attendance: TravelAttendanceSummaryView }> {
      const attendance: TravelAttendanceSummaryView = {
        employee: '张三', start: '2026-11-01', end: '2026-11-30', validDays: 20, missingDays: 0,
        missingDates: [], leaveCount: 0, travelCount: 0, checkedAt: new Date().toISOString(),
      }
      return { detail: store.setAttendance(caseId, attendance), attendance }
    },
  }
  const batch = new TravelBatchService(store, connectors)
  batch.start('manual', 'one')
  const first = await batch.waitForIdle()
  expect(first?.connectorId).toBe('one')
  expect(first?.items.map(item => item.instanceId)).toEqual(['one-a'])
  expect(imports).toEqual(['one-a'])

  batch.start('manual', null)
  const all = await batch.waitForIdle()
  expect(all?.connectorId).toBeNull()
  expect(all?.items.map(item => item.instanceId).sort()).toEqual(['one-a', 'two-a'])
  expect(imports).toEqual(['one-a', 'two-a'])
})
