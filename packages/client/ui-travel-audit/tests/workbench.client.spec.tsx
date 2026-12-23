// @vitest-environment jsdom
/** The travel audit workbench registers its entry, creates cases, runs the deterministic audit, and saves corrections. */
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import {
  findStandardRow, resolveTravelFacts,
  type TravelAuditCase, type TravelAuditRun, type TravelCaseDetail, type TravelCaseSummary,
  type TravelClaimParse, type TravelStandardSnapshot,
} from '../src/domain.ts'
import { apply, inject } from '../src/client/index.ts'
import { TRAVEL_AUDIT_LOCALE_NAMESPACE, TRAVEL_AUDIT_PANEL_ID } from '../src/client/constants.ts'
import type { TravelBatchItemView } from '../src/shared.ts'
import { filterBatchItemsByScope } from '../src/client/travel/QueuePanel.tsx'

let runtime: SlotTestRuntime | undefined

afterEach(async () => {
  if (runtime !== undefined) await runtime.dispose()
  runtime = undefined
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function bench() {
  const current = await SlotTestRuntime.create()
  runtime = current
  const locale = new LocaleRuntime(current.ctx)
  locale.setLocale('en')
  current.ctx.provide('locale', locale)
  current.slots.installLocale(locale)
  const pickDirectory = vi.fn(async (): Promise<string | null> => null)
  current.ctx.provide('uiWorkspace', { pickDirectory } as never)
  await current.declare({
    main: { kind: 'keyed', scope: 'root' },
    'sidebar.panellist': { kind: 'list', scope: 'root' },
  })
  await current.mount({ inject, apply })
  return { runtime: current, locale, pickDirectory }
}

const NOW = '2026-12-22T08:00:00.000Z'

const standard: TravelStandardSnapshot = {
  fileName: 'standards.xlsx', sha256: 's'.repeat(64), importedAt: NOW, digest: 'd'.repeat(64),
  rows: [{
    sourceRow: 3, company: '三荣', department: '销售一部', name: '张三',
    accommodation: 200, accommodationRaw: '200', transport: 0, transportRaw: '0',
    meal: 30, mealRaw: '30', resident: '武义', notes: '油补0.5元/公里 车补500元/月',
  }],
  generalRules: [], warnings: [],
}

const claim: TravelClaimParse = {
  fileName: 'claim.xlsx', sheetName: '差旅费样版', applicant: '张三', department: '华东', purpose: '客户拜访',
  periodStart: '2026-11-01', periodEnd: '2026-11-30',
  amounts: {
    oilSubsidy: 3329, carAllowance: 500, accommodation: 1797.83, toll: 150,
    meal: null, transportSubsidy: null, transportTickets: null, parking: null, other: 0,
  },
  total: 5776.83, km: 6658, tollLineTotal: 150,
  evidence: { total: 'B13', oilSubsidy: 'L8', toll: 'L9', accommodation: 'L11', tollLineTotal: 'K5:K6', km: 'B14' },
  warnings: [],
}

function seededCase(): TravelAuditCase {
  return {
    id: 'case-1', name: 'November travel', createdAt: NOW, updatedAt: NOW,
    files: [
      { id: 'file-claim', name: 'claim.xlsx', relativePath: 'claim.xlsx', size: 12000, sha256: 'c'.repeat(64), addedAt: NOW, kind: 'claim' },
      { id: 'file-hotel', name: 'hotel.pdf', relativePath: 'hotel.pdf', size: 45000, sha256: 'h'.repeat(64), addedAt: NOW, kind: 'invoice' },
    ],
    invoices: [{
      id: 'inv-1', fileId: 'file-hotel', fileName: 'hotel.pdf', page: 1,
      invoiceNo: 'ACC-1', invoiceDate: '2026-11-10', total: 1797.83, category: 'accommodation',
      source: 'pdf-text', note: '',
    }],
    claim, manual: {},
  }
}

interface FakeResponse { ok: boolean; status: number; json(): Promise<unknown> }
interface FakeServer {
  standard: TravelStandardSnapshot | null
  cases: TravelAuditCase[]
  runs: TravelAuditRun[]
  lastManual: Record<string, unknown> | null
  batchRuns: number
  workspace: { directory: string | null; exists: boolean; summaryPath: string | null; summaryUpdatedAt: string | null }
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<FakeResponse>
}

function detailOf(state: FakeServer, item: TravelAuditCase): TravelCaseDetail {
  const facts = resolveTravelFacts(item.claim, item.manual)
  return { case: item, facts, standardRow: findStandardRow(state.standard, facts.applicant) }
}

function summaryOf(state: FakeServer, item: TravelAuditCase): TravelCaseSummary {
  const facts = resolveTravelFacts(item.claim, item.manual)
  const latest = state.runs.filter(run => run.caseId === item.id)[0]
  return {
    id: item.id, name: item.name, applicant: facts.applicant, updatedAt: item.updatedAt,
    fileCount: item.files.length, invoiceCount: item.invoices.length, claimedTotal: facts.claimedTotal,
    conclusion: latest?.conclusion ?? null, lastAuditedAt: latest?.createdAt ?? null,
  }
}

function makeFailedRun(item: TravelAuditCase, detail: TravelCaseDetail): TravelAuditRun {
  return {
    id: 'run-1', caseId: item.id, workflowId: 'travel.audit', workflowVersion: 1, rulesVersion: 3,
    createdAt: NOW, conclusion: 'failed', inputDigest: 'a'.repeat(64), outputDigest: 'b'.repeat(64),
    facts: detail.facts, standardRow: detail.standardRow, standardDigest: standard.digest,
    invoiceSummary: { invoiceCount: 1, uniqueCount: 1, unreadableCount: 0, total: 1797.83,
      accommodation: 1797.83, toll: 0, transport: 0, parking: 0, other: 0 },
    findings: [
      { id: 'f-oil', code: 'oil-claim-mismatch', status: 'fail', material: false,
        params: { claimed: '3329.00', expected: '2000.00', diff: '1329.00', km: '4000.00', rate: '0.5' },
        evidence: ['claim.xlsx! L8'], impact: 1329 },
      { id: 'f-standard', code: 'standard-matched', status: 'pass', material: false,
        params: { name: '张三', department: '销售一部', row: '3' }, evidence: ['报销标准! 第3行'], impact: null },
      { id: 'f-approval-km', code: 'oil-km-no-approval', status: 'manual', material: true,
        params: { claimKm: '6658.00' }, evidence: ['claim.xlsx! B9'], impact: null },
    ],
    steps: [
      { id: 'snapshot', version: 1, inputDigest: 'a'.repeat(64), outputDigest: 'a'.repeat(64) },
      { id: 'commit', version: 1, inputDigest: 'b'.repeat(64), outputDigest: 'b'.repeat(64) },
    ],
    claimedTotal: detail.facts.claimedTotal, estimatedAdjustment: 1329, estimatedPayable: 4447.83,
  }
}

function createFakeServer(seed: { caseItem?: TravelAuditCase; withStandard?: boolean } = {}): FakeServer {
  const state: FakeServer = {
    standard: seed.withStandard === false ? null : standard,
    cases: seed.caseItem === undefined ? [] : [seed.caseItem],
    runs: [],
    lastManual: null,
    batchRuns: 0,
    workspace: { directory: null, exists: false, summaryPath: null, summaryUpdatedAt: null },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({ ok: false, code: 'not-found' }) }),
  }
  let sequence = 0
  const reply = (payload: unknown, status = 200): Promise<FakeResponse> => Promise.resolve({
    ok: status < 400, status, json: async () => payload,
  })
  state.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost')
    const path = url.pathname.replace(/^\/api\/travel-audit/, '')
    const method = init?.method ?? 'GET'
    const bodyText = typeof init?.body === 'string' ? init.body : null
    const body = (bodyText === null ? {} : JSON.parse(bodyText) as Record<string, unknown>)
    if (path === '/standard' && method === 'GET') return reply({ ok: true, standard: state.standard })
    if (path === '/workspace' && method === 'GET') return reply({ ok: true, workspace: state.workspace })
    if (path === '/workspace' && method === 'PUT') {
      state.workspace = { directory: typeof body.directory === 'string' ? body.directory : null, exists: true, summaryPath: null, summaryUpdatedAt: null }
      return reply({ ok: true, workspace: state.workspace })
    }
    if (path === '/batch/status' && method === 'GET') return reply({ ok: true, state: null })
    if (path === '/batch/run' && method === 'POST') {
      state.batchRuns += 1
      const now = new Date().toISOString()
      return reply({ ok: true, state: {
        id: 'batch-empty', trigger: body.trigger === 'auto' ? 'auto' : 'manual', connectorId: null, phase: 'done', startedAt: now,
        finishedAt: now, total: 0, completed: 0, items: [], error: null, summaryPath: null, summaryError: null,
      } })
    }
    if (path === '/cases' && method === 'GET') {
      return reply({ ok: true, cases: state.cases.map(item => summaryOf(state, item)) })
    }
    if (path === '/cases' && method === 'POST') {
      const now = new Date().toISOString()
      const item: TravelAuditCase = {
        id: `case-${++sequence}`, name: typeof body.name === 'string' ? body.name : 'Untitled audit',
        createdAt: now, updatedAt: now, files: [], invoices: [], claim: null, manual: {},
      }
      state.cases.push(item)
      return reply({ ok: true, detail: detailOf(state, item) })
    }
    const caseMatch = /^\/cases\/([^/]+)$/.exec(path)
    const runsMatch = /^\/cases\/([^/]+)\/runs$/.exec(path)
    const auditMatch = /^\/cases\/([^/]+)\/audit$/.exec(path)
    const id = caseMatch?.[1] ?? runsMatch?.[1] ?? auditMatch?.[1] ?? ''
    const item = state.cases.find(entry => entry.id === id)
    if (caseMatch !== null && item !== undefined) {
      if (method === 'GET') return reply({ ok: true, detail: detailOf(state, item) })
      if (method === 'PATCH') {
        let manual = item.manual
        if (body.manual === null) manual = {}
        else if (typeof body.manual === 'object' && body.manual !== null) {
          state.lastManual = body.manual as Record<string, unknown>
          const previous = manual
          const next = body.manual as typeof previous
          manual = { ...previous, ...next }
        }
        const updated: TravelAuditCase = {
          ...item,
          name: typeof body.name === 'string' ? body.name : item.name,
          manual,
          updatedAt: new Date().toISOString(),
        }
        state.cases[state.cases.indexOf(item)] = updated
        return reply({ ok: true, detail: detailOf(state, updated) })
      }
    }
    if (runsMatch !== null && method === 'GET' && item !== undefined) {
      return reply({ ok: true, runs: state.runs.filter(run => run.caseId === id) })
    }
    if (auditMatch !== null && method === 'POST' && item !== undefined) {
      const detail = detailOf(state, item)
      const run = makeFailedRun(item, detail)
      state.runs.unshift(run)
      return reply({ ok: true, run, detail })
    }
    return reply({ ok: false, code: 'not-found' }, 404)
  }
  return state
}

async function openSeededCase(view: ReturnType<SlotTestRuntime['renderSlot']>['view']): Promise<void> {
  await waitFor(() => { expect(view.getByRole('button', { name: /November travel/ })).toBeTruthy() })
  fireEvent.click(view.getByRole('button', { name: /November travel/ }))
}

it('registers the left-sidebar travel audit entry and its keyed main page', async () => {
  const server = createFakeServer()
  vi.stubGlobal('fetch', server.fetch)
  const { runtime, locale } = await bench()
  const sidebar = runtime.slots.entries('sidebar.panellist')
  expect(sidebar).toHaveLength(1)
  expect(sidebar[0]?.options.id).toBe(TRAVEL_AUDIT_PANEL_ID)
  const icon = runtime.renderSlot('sidebar.panellist', { size: 16, active: false }, { only: TRAVEL_AUDIT_PANEL_ID })
  expect(icon.container.querySelector('svg')).not.toBeNull()
  locale.setLocale('zh')
  await waitFor(() => { expect(locale.bind(TRAVEL_AUDIT_LOCALE_NAMESPACE)('panel.label')).toBe('差旅报销审核') })
  expect(runtime.slots.entries('main').some(entry => entry.options.key === TRAVEL_AUDIT_PANEL_ID)).toBe(true)
})

it('creates an audit case from an empty workspace', async () => {
  const server = createFakeServer()
  vi.stubGlobal('fetch', server.fetch)
  const { runtime } = await bench()
  const { view } = runtime.renderSlot('main', {}, { entryKey: TRAVEL_AUDIT_PANEL_ID })
  expect(view.getByRole('heading', { name: 'Travel expense audit' })).toBeTruthy()
  await waitFor(() => { expect(view.getAllByRole('button', { name: 'New audit' }).length).toBeGreaterThan(0) })
  fireEvent.click(view.getAllByRole('button', { name: 'New audit' })[0]!)
  await waitFor(() => { expect(server.cases).toHaveLength(1) })
  expect(view.getByLabelText('Case name')).toBeTruthy()
  expect(view.getByRole('heading', { name: 'Audit summary' })).toBeTruthy()
  expect(view.getByText('No audit has been run for this case yet.')).toBeTruthy()
  const more = view.getByText('More views').closest('details')
  expect(more?.open).toBe(false)
  fireEvent.click(view.getByText('More views'))
  expect(more?.open).toBe(true)
  fireEvent.click(view.getByRole('tab', { name: 'Audit inputs' }))
  expect(view.getByRole('heading', { name: 'Audit inputs and manual corrections' })).toBeTruthy()
  fireEvent.click(view.getByRole('tab', { name: 'Materials & invoices' }))
  expect(view.getByRole('button', { name: 'Upload files' })).toBeTruthy()
  expect(view.getByRole('button', { name: 'Run audit' })).toBeTruthy()
})

it('runs the deterministic audit, filters findings, and shows evidence and digests', async () => {
  const server = createFakeServer({ caseItem: seededCase() })
  vi.stubGlobal('fetch', server.fetch)
  const { runtime } = await bench()
  const { view } = runtime.renderSlot('main', {}, { entryKey: TRAVEL_AUDIT_PANEL_ID })
  await openSeededCase(view)
  await waitFor(() => { expect(view.getByRole('button', { name: 'Run audit' })).toBeTruthy() })
  expect(view.getByRole('heading', { name: 'Audit summary' })).toBeTruthy()
  expect(view.getByText('No audit has been run for this case yet.')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Run audit' }))
  await waitFor(() => { expect(server.runs).toHaveLength(1) })
  await waitFor(() => { expect(view.getByRole('button', { name: 'Run audit again' })).toBeTruthy() })
  expect(view.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true')
  expect(view.getAllByText('Not passed').length).toBeGreaterThanOrEqual(1)
  expect(view.getAllByText(/Fuel subsidy:/).length).toBeGreaterThan(0)
  fireEvent.click(view.getByRole('tab', { name: 'Audit result' }))
  expect(view.getByText('Input aaaaaaaaaaaa · output bbbbbbbbbbbb')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: /Manual checks \(1\)/ }))
  expect(view.getByText(/The kilometres written on the approval form have not been entered/)).toBeTruthy()
  expect(view.queryByText(/Fuel subsidy:/)).toBeNull()
  fireEvent.click(view.getByRole('button', { name: /Passed \(1\)/ }))
  expect(view.getByText('Matched standards row 3: 张三 (销售一部).')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'All (3)' }))
  expect(view.getByRole('button', { name: 'Run audit again' })).toBeTruthy()
  fireEvent.click(view.getByRole('tab', { name: 'Overview' }))
  await waitFor(() => { expect(view.getByRole('heading', { name: 'Audit summary' })).toBeTruthy() })
  expect(view.getByRole('heading', { name: 'Matched standards details' })).toBeTruthy()
  expect(view.getByRole('heading', { name: 'Materials & invoice coverage' })).toBeTruthy()
  expect(view.getByText(/Fixed car allowance/)).toBeTruthy()
  expect(view.getByText('Applicant: 张三')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'View all findings' }))
  expect(view.getByRole('tab', { name: 'Audit result' }).getAttribute('aria-selected')).toBe('true')
  expect(view.getAllByText(/Fuel subsidy:/).length).toBeGreaterThan(0)
})

it('waits for a manual audit workflow and lets the user choose a workspace directory', async () => {
  const server = createFakeServer()
  vi.stubGlobal('fetch', server.fetch)
  const { runtime, pickDirectory } = await bench()
  pickDirectory.mockResolvedValueOnce('D:\\Audit workspace')
  const { view } = runtime.renderSlot('main', {}, { entryKey: TRAVEL_AUDIT_PANEL_ID })
  await waitFor(() => { expect(view.getByRole('heading', { name: 'Approval queue' })).toBeTruthy() })
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 500) }) })
  expect(server.batchRuns).toBe(0)
  expect(view.getByRole('button', { name: 'Run audit workflow' })).toBeTruthy()
  fireEvent.click(await view.findByRole('button', { name: 'Choose workspace' }))
  await waitFor(() => { expect(server.workspace.directory).toBe('D:\\Audit workspace') })
  await waitFor(() => { expect(view.getByRole('button', { name: 'Change folder' })).toBeTruthy() })
  expect(view.getByText('D:\\Audit workspace')).toBeTruthy()
  expect(pickDirectory).toHaveBeenCalledOnce()
  fireEvent.click(view.getByRole('button', { name: 'Run audit workflow' }))
  await waitFor(() => { expect(server.batchRuns).toBe(1) })
})

it('saves reviewer corrections as manual overrides for the active case', async () => {
  const server = createFakeServer({ caseItem: seededCase() })
  vi.stubGlobal('fetch', server.fetch)
  const { runtime } = await bench()
  const { view } = runtime.renderSlot('main', {}, { entryKey: TRAVEL_AUDIT_PANEL_ID })
  await openSeededCase(view)
  await waitFor(() => { expect(view.getByRole('heading', { name: 'Audit summary' })).toBeTruthy() })
  fireEvent.click(view.getByText('More views'))
  fireEvent.click(view.getByRole('tab', { name: 'Audit inputs' }))
  await waitFor(() => { expect(view.getByLabelText('Approval-form kilometres')).toBeTruthy() })
  const approvalKm = view.getByLabelText('Approval-form kilometres') as HTMLInputElement
  await act(async () => { fireEvent.change(approvalKm, { target: { value: '6658' } }) })
  fireEvent.click(view.getByRole('button', { name: 'Save corrections' }))
  await waitFor(() => { expect(server.lastManual).not.toBeNull() })
  expect(server.lastManual).toMatchObject({ approvalKm: 6658, applicant: '张三' })
  expect(server.cases[0]?.manual.approvalKm).toBe(6658)
  await waitFor(() => { expect(view.getByText('Manual corrections are active for this case.')).toBeTruthy() })
  expect(await view.findByRole('status')).toBeTruthy()
})

it('restricts a cached approval batch to the selected DingTalk company', () => {
  const item = (connectorId: string, connectorLabel: string): TravelBatchItemView => ({
    connectorId, connectorLabel, instanceId: `${connectorId}-1`, title: `${connectorLabel} approval`, applicant: '张三',
    department: '销售一部', periodStart: '2026-11-01', periodEnd: '2026-11-30', claimedTotal: 100,
    stage: 'done', caseId: null, conclusion: 'passed', estimatedAdjustment: 0, estimatedPayable: 100,
    link: null, findings: [], files: [], invoiceSummary: null, attendance: null, warnings: [], error: null, runCreated: false,
  })
  const mixed = [item('a', '甲公司'), item('b', '乙公司')]
  expect(filterBatchItemsByScope(mixed, null)).toEqual(mixed)
  expect(filterBatchItemsByScope(mixed, 'a').map(entry => entry.connectorId)).toEqual(['a'])
  expect(filterBatchItemsByScope(mixed, 'c')).toEqual([])
})
