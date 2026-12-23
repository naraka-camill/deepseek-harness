// @vitest-environment node
/** Deterministic audit rules, invoice deduplication, digest stability, and store persistence. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { TravelAuditCase, TravelFileRecord, TravelInvoiceRecord, TravelStandardSnapshot } from '../src/domain.ts'
import { parseManualFacts } from '../src/host/api.ts'
import { runTravelAudit } from '../src/host/engine.ts'
import { TravelAuditStore } from '../src/host/store.ts'
import { claimWorkbookBytes, standardWorkbookBytes } from './fixtures.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

async function seeded(): Promise<{
  root: string
  store: TravelAuditStore
  standard: TravelStandardSnapshot
  caseData: TravelAuditCase
}> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-travel-audit-'))
  roots.push(root)
  const store = new TravelAuditStore(root)
  const standard = await store.setStandard('业务员报销标准.xlsx', await standardWorkbookBytes())
  const created = store.createCase({ name: '差旅测试' })
  const added = await store.addFile(created.case.id, { name: 'claim.xlsx', bytes: await claimWorkbookBytes() })
  return { root, store, standard, caseData: added.detail.case }
}

function invoice(
  id: string, total: number, category: TravelInvoiceRecord['category'], invoiceNo: string | null = id,
  fileId = 'invoice-file',
): TravelInvoiceRecord {
  return {
    id, fileId, fileName: `${id}.pdf`, page: 1, invoiceNo, invoiceDate: '2026-11-10', total,
    category, source: 'pdf-text', note: '',
  }
}

function standardPassInvoices(): TravelInvoiceRecord[] {
  return [
    invoice('acc-1', 1797.83, 'accommodation', 'ACC-1'),
    invoice('toll-1', 150, 'toll', 'TOLL-1'),
    invoice('other-1', 200, 'other', 'OTHER-1'),
  ]
}

it('recalculates oil, standalone and bundled car allowance, tolerances, and deterministic digests', async () => {
  const { standard, caseData } = await seeded()
  const base: TravelAuditCase = { ...caseData, invoices: standardPassInvoices() }
  const passCase: TravelAuditCase = { ...base, manual: { approvalKm: 6658, missingAttendanceDays: 0 } }
  const passRun = runTravelAudit(passCase, standard, 'run-1', '2026-12-22T00:00:00.000Z')
  expect(passRun.conclusion).toBe('passed')
  expect(passRun.findings.filter(item => item.status === 'fail')).toHaveLength(0)
  expect(passRun.findings.map(item => item.code)).toEqual(expect.arrayContaining([
    'claim-sum-ok', 'oil-claim-ok', 'car-allowance-ok', 'toll-within-invoices',
    'accommodation-within-cap', 'monthly-cap-ok',
  ]))
  expect(passRun.estimatedPayable).toBe(5776.83)

  const bundled: TravelAuditCase = {
    ...base, manual: { approvalKm: 6658, missingAttendanceDays: 0, amounts: { oilSubsidy: 3829, carAllowance: null } },
  }
  const bundledRun = runTravelAudit(bundled, standard, 'run-bundle', '2026-12-22T00:00:00.000Z')
  expect(bundledRun.conclusion).toBe('passed')
  expect(bundledRun.findings.map(item => item.code)).toContain('oil-car-bundled-ok')

  const wrongKm: TravelAuditCase = { ...base, manual: { approvalKm: 4000, missingAttendanceDays: 0 } }
  const wrongRun = runTravelAudit(wrongKm, standard, 'run-2', '2026-12-22T00:00:00.000Z')
  expect(wrongRun.conclusion).toBe('failed')
  expect(wrongRun.findings.find(item => item.code === 'oil-claim-mismatch')).toMatchObject({ status: 'fail', impact: 1329 })
  expect(wrongRun.estimatedPayable).toBe(4447.83)

  const repeat = runTravelAudit(passCase, standard, 'run-other-id', '2027-01-01T00:00:00.000Z')
  expect(repeat.inputDigest).toBe(passRun.inputDigest)
  expect(repeat.outputDigest).toBe(passRun.outputDigest)

  const legacyAttendance = { ...passCase, manual: { ...passCase.manual, missingAttendanceDays: 7 } }
  const ignored = runTravelAudit(legacyAttendance, standard, 'run-attendance-ignored', '2027-01-01T00:00:00.000Z')
  expect(ignored.inputDigest).toBe(passRun.inputDigest)
  expect(ignored.outputDigest).toBe(passRun.outputDigest)
  expect(ignored.findings.map(item => item.code)).not.toContain('attendance-unverified')
})

it('detects toll over-claim and duplicate invoice numbers without double counting', async () => {
  const { standard, caseData } = await seeded()
  const overCase: TravelAuditCase = {
    ...caseData, invoices: standardPassInvoices(),
    manual: {
      approvalKm: 6658, missingAttendanceDays: 0,
      amounts: { toll: 200 }, claimedTotal: 5826.83,
    },
  }
  const over = runTravelAudit(overCase, standard, 'run-over', '2026-12-22T00:00:00.000Z')
  expect(over.conclusion).toBe('failed')
  expect(over.findings.find(item => item.code === 'toll-over-claim')).toMatchObject({ status: 'fail', impact: 50 })

  const duplicateCase: TravelAuditCase = {
    ...caseData,
    invoices: [
      ...standardPassInvoices(), invoice('dup-1', 1797.83, 'accommodation', 'ACC-1'),
    ],
    manual: { approvalKm: 6658, missingAttendanceDays: 0 },
  }
  const deduped = runTravelAudit(duplicateCase, standard, 'run-dup', '2026-12-22T00:00:00.000Z')
  expect(deduped.invoiceSummary.uniqueCount).toBe(3)
  expect(deduped.invoiceSummary.accommodation).toBe(1797.83)
  expect(deduped.findings.find(item => item.code === 'duplicate-invoice')).toMatchObject({ status: 'manual', material: false })
  expect(deduped.conclusion).toBe('passed')

  const tollSummaryFile: TravelFileRecord = {
    id: 'summary-file', name: 'apply.pdf', relativePath: 'apply.pdf', size: 1, sha256: 's'.repeat(64),
    addedAt: '2026-12-22T00:00:00.000Z', kind: 'toll-summary', summaryTotal: 150,
  }
  const summaryCase: TravelAuditCase = {
    ...caseData, files: [...caseData.files, tollSummaryFile],
    invoices: [invoice('acc-1', 1797.83, 'accommodation', 'ACC-1')],
    manual: { approvalKm: 6658, missingAttendanceDays: 0 },
  }
  const summaryRun = runTravelAudit(summaryCase, standard, 'run-summary', '2026-12-22T00:00:00.000Z')
  expect(summaryRun.invoiceSummary.toll).toBe(150)
  expect(summaryRun.findings.map(item => item.code)).toContain('toll-within-invoices')
  expect(summaryRun.conclusion).toBe('passed')
})

it('validates manual overrides at the API boundary', () => {
  expect(parseManualFacts({
    approvalKm: 6658, missingAttendanceDays: 0, travelStart: '2026-11-01',
    amounts: { oilSubsidy: 3829, carAllowance: null },
  })).toEqual({
    approvalKm: 6658, missingAttendanceDays: 0, travelStart: '2026-11-01',
    amounts: { oilSubsidy: 3829, carAllowance: null },
  })
  expect(() => parseManualFacts({ approvalKm: -1 })).toThrow()
  expect(() => parseManualFacts({ travelStart: '2026-02-31' })).toThrow()
  expect(() => parseManualFacts({ amounts: { unknown: 1 } })).toThrow()
})

it('persists standards, manual overrides and runs; duplicate uploads are no-ops', async () => {
  const { root, store, caseData } = await seeded()
  const id = caseData.id
  const claimBytes = await claimWorkbookBytes()
  const duplicate = await store.addFile(id, { name: 'claim-copy.xlsx', bytes: claimBytes })
  expect(duplicate.added).toBe(false)
  const bumped = await store.addFile(id, { name: 'return.txt', bytes: new Uint8Array([1]) }).catch((error: unknown) => error)
  expect(bumped).toMatchObject({ code: 'unsupported-file' })

  store.patchCase(id, { manual: { approvalKm: 6658, missingAttendanceDays: 0 } })
  const first = store.runAudit(id)
  expect(first.conclusion).toBe('passed')
  const second = store.runAudit(id)
  expect(second.inputDigest).toBe(first.inputDigest)
  expect(second.outputDigest).toBe(first.outputDigest)

  const reopened = new TravelAuditStore(root)
  const detail = reopened.getCase(id)
  expect(detail?.case.manual).toMatchObject({ approvalKm: 6658, missingAttendanceDays: 0 })
  expect(detail?.facts.approvalKm).toBe(6658)
  expect(detail?.standardRow?.name).toBe('张三')
  expect(reopened.listRuns(id)).toHaveLength(2)
  expect(reopened.getStandard()?.rows).toHaveLength(2)

  await expect(reopened.addFile(id, { name: 'again.xlsx', bytes: new Uint8Array() })).rejects.toMatchObject({ code: 'empty-file' })
  reopened.deleteCase(id)
  expect(reopened.getCase(id)).toBeUndefined()
  expect(reopened.listRuns(id)).toHaveLength(0)
})

it('keeps explicit cautions, passes without hard errors, but sends missing core data or unreadable invoices to needs-review', async () => {
  const { standard, caseData } = await seeded()
  const sparse: TravelAuditCase = { ...caseData, invoices: standardPassInvoices() }
  const run = runTravelAudit(sparse, standard, 'run-sparse', '2026-12-22T00:00:00.000Z')
  expect(run.conclusion).toBe('passed')
  expect(run.findings.map(item => item.code)).toContain('oil-km-no-approval')
  expect(run.findings.map(item => item.code)).not.toContain('attendance-unverified')
  expect(run.findings.filter(item => item.status === 'fail')).toHaveLength(0)
  const withoutStandard = runTravelAudit(sparse, null, 'run-no-standard', '2026-12-22T00:00:00.000Z')
  expect(withoutStandard.conclusion).toBe('needs-review')
  expect(withoutStandard.findings.map(item => item.code)).toContain('standard-missing')
  const withUnreadable: TravelAuditCase = {
    ...sparse,
    files: [...sparse.files, {
      id: 'scan-file', name: 'scan.pdf', relativePath: 'scan.pdf', size: 1, sha256: 'e'.repeat(64),
      addedAt: '2026-12-22T00:00:00.000Z', kind: 'invoice',
    }],
  }
  const unreadableRun = runTravelAudit(withUnreadable, standard, 'run-unreadable', '2026-12-22T00:00:00.000Z')
  expect(unreadableRun.invoiceSummary.unreadableCount).toBe(1)
  expect(unreadableRun.findings.map(item => item.code)).toContain('invoice-unreadable')
  expect(unreadableRun.conclusion).toBe('needs-review')
})
