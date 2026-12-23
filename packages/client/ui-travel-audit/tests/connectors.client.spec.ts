// @vitest-environment node
/** DingTalk approval normalization/import and XiaoBu attendance sync through the connector service. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { TravelConnectorService } from '../src/host/connectors.ts'
import { TravelAuditStore } from '../src/host/store.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

const config = {
  version: 1,
  dingtalk: [{
    id: 'demo', label: 'Demo company', clientId: 'demo-client', clientSecret: 'demo-secret',
    processCode: 'PROC-DEMO', corpId: 'ding-demo-corp',
  }],
  xiaobu: { label: 'XiaoBu', appId: 'demo-app', appSecretKey: 'demo-secret-key', apiBase: 'https://xiaobu.example.test' },
}

const detail = {
  title: '唐兵提交的差旅费报销', status: 'RUNNING', createTime: '2026-12-13T13:13Z',
  formComponentValues: [
    { componentType: 'TextField', name: '报销人', value: '唐兵' },
    { componentType: 'TextField', name: '部门', value: '销售一部' },
    { componentType: 'TextField', name: '出差事由', value: '客户回访' },
    {
      componentType: 'TableField', name: '差旅费报销明细',
      value: JSON.stringify([{ rowValue: [
        { label: ['开始时间', '结束时间'], value: ['2026-11-01', '2026-11-30'] },
        { label: '报销金额（元）', value: '7893.29' },
      ] }]),
      extValue: JSON.stringify({ statValue: [{ num: '7893.29', label: '总报销金额（元）' }] }),
    },
    { componentType: 'DDAttachment', name: '附件', value: JSON.stringify([{ fileId: 'file-1', fileName: 'receipt.png' }]) },
  ],
}

function fakeFetch(url: URL, init?: RequestInit): Response | null {
  const method = init?.method ?? 'GET'
  if (url.hostname === 'oapi.dingtalk.com' && url.pathname === '/gettoken') return json({ errcode: 0, access_token: 'token-demo' })
  if (url.pathname === '/v1.0/workflow/processes/instanceIds/query' && method === 'POST') {
    const body = record(typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null)
    return json({ success: true, result: { list: body?.processCode === 'PROC-DEMO' ? ['inst-1'] : [] } })
  }
  if (url.pathname === '/v1.0/workflow/processInstances' && method === 'GET') return json({ success: true, result: detail })
  if (url.pathname === '/v1.0/workflow/processInstances/spaces/files/urls/download' && method === 'POST') {
    return json({ success: true, result: { downloadUri: 'https://files.example.test/file-1' } })
  }
  if (url.hostname === 'files.example.test' && url.pathname === '/file-1') {
    return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { status: 200, headers: { 'content-type': 'image/png' } })
  }
  if (url.pathname === '/waiqin/openapi/attendance/recordList') {
    return json({ ok: true, list: [{ user_name: '唐兵', presence_day_list: [
      { day: 20261101, presence_type_list: [{ click_time: '08:00' }] },
      { day: 20261102, presence_type_list: [{ click_time: '未打卡' }] },
      { day: 20261103, presence_type_list: [{ click_time: '09:00' }] },
    ] }] })
  }
  if (url.pathname === '/waiqin/openapi/attendance/noclickList') {
    return json({ ok: true, list: [
      { user_name: '唐兵', date: '2026-11-02' }, { user_name: '唐兵', date: '2026-11-02' },
      { user_name: '唐兵', date: '2026-11-05' }, { user_name: '他人', date: '2026-11-06' },
    ] })
  }
  if (url.pathname === '/wq/openapi/approve/leave/index') return json({ ok: true, list: [{ user_name: '唐兵' }] })
  if (url.pathname === '/wq/openapi/approve/travel/index') return json({ ok: true, list: [] })
  return null
}

function makeService(): { root: string; store: TravelAuditStore; service: TravelConnectorService; requested: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-travel-connectors-'))
  roots.push(root)
  writeFileSync(join(root, 'connectors.json'), JSON.stringify(config))
  const requested: string[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const url = new URL(raw)
    requested.push(url.pathname)
    const result = fakeFetch(url, init)
    if (result === null) return json({ message: 'unexpected route' }, 404)
    return result
  })
  const store = new TravelAuditStore(root)
  return { root, store, service: new TravelConnectorService(root, store, fetchImpl), requested }
}

it('lists DingTalk approvals with travel fields, an applink URL, and attachment count', async () => {
  const { service } = makeService()
  expect(service.status()).toEqual({
    dingtalk: [{
      id: 'demo', label: 'Demo company', clientId: 'demo-client', processCode: 'PROC-DEMO', corpId: 'ding-demo-corp',
      hasClientSecret: true,
    }],
    xiaobu: { label: 'XiaoBu' },
  })
  const list = await service.listDingTalkApprovals(30)
  expect(list).toHaveLength(1)
  expect(list[0]).toMatchObject({
    connectorId: 'demo', instanceId: 'inst-1', applicant: '唐兵', department: '销售一部', purpose: '客户回访',
    periodStart: '2026-11-01', periodEnd: '2026-11-30', claimedTotal: 7893.29, status: 'RUNNING', attachmentCount: 1,
    importedCaseId: null,
  })
  const link = new URL(list[0]?.link ?? '')
  expect(link.origin + link.pathname).toBe('https://applink.dingtalk.com/approval/detail')
  expect(link.searchParams.get('corpId')).toBe('ding-demo-corp')
  expect(link.searchParams.get('instanceId')).toBe('inst-1')
  expect(link.searchParams.get('from')).toBe('demo-client')
})

it('adds, edits, and removes DingTalk credentials without exposing or erasing saved secrets', () => {
  const { root, service } = makeService()
  const added = service.saveDingTalkConnector({
    id: null, label: 'New company', clientId: 'new-client', clientSecret: 'new-secret', processCode: 'PROC-NEW', corpId: '',
  })
  const created = added.dingtalk.find(item => item.label === 'New company')
  expect(created).toMatchObject({ clientId: 'new-client', processCode: 'PROC-NEW', corpId: '', hasClientSecret: true })
  expect(JSON.stringify(added)).not.toContain('new-secret')
  const edited = service.saveDingTalkConnector({
    id: created?.id ?? '', label: 'Renamed company', clientId: 'new-client-2', clientSecret: '', processCode: 'PROC-NEW-2', corpId: 'new-corp',
  })
  expect(edited.dingtalk.find(item => item.id === created?.id)).toMatchObject({
    label: 'Renamed company', clientId: 'new-client-2', processCode: 'PROC-NEW-2', corpId: 'new-corp', hasClientSecret: true,
  })
  const saved = record(JSON.parse(readFileSync(join(root, 'connectors.json'), 'utf8')))
  expect(record(Array.isArray(saved?.dingtalk) ? saved.dingtalk.find(item => record(item)?.id === created?.id) : null)?.clientSecret).toBe('new-secret')
  expect(JSON.stringify(edited)).not.toContain('new-secret')
  const removed = service.removeDingTalkConnector(created?.id ?? '')
  expect(removed.dingtalk.map(item => item.id)).toEqual(['demo'])
  expect(service.status().dingtalk.map(item => item.id)).toEqual(['demo'])
})


it('imports an approval once, fills approval facts, downloads attachments, and links later list reads', async () => {
  const { service } = makeService()
  const first = await service.importDingTalkApproval('demo', 'inst-1')
  expect(first.created).toBe(true)
  expect(first.importedFiles).toBe(1)
  expect(first.attachmentCount).toBe(1)
  expect(first.warnings).toEqual([])
  expect(first.detail.facts).toMatchObject({
    applicant: '唐兵', department: '销售一部', travelStart: '2026-11-01', travelEnd: '2026-11-30',
    claimedTotal: 7893.29, approvalTotal: 7893.29, nights: 29,
  })
  expect(first.detail.case.files).toHaveLength(1)
  expect(first.detail.case.name).toBe('Demo company · 唐兵提交的差旅费报销')
  expect(first.detail.case.approvalCreatedAt).toBe('2026-12-13T13:13:00.000Z')
  const second = await service.importDingTalkApproval('demo', 'inst-1')
  expect(second.created).toBe(false)
  expect(second.detail.case.id).toBe(first.detail.case.id)
  expect((await service.listDingTalkApprovals(30))[0]?.importedCaseId).toBe(first.detail.case.id)
})

it('syncs XiaoBu attendance into display-only case data without changing audit facts', async () => {
  const { service } = makeService()
  const imported = await service.importDingTalkApproval('demo', 'inst-1')
  const { attendance, detail } = await service.syncAttendance(imported.detail.case.id)
  expect(attendance).toMatchObject({
    employee: '唐兵', validDays: 2, missingDays: 2, missingDates: ['2026-11-02', '2026-11-05'],
    leaveCount: 1, travelCount: 0, start: '2026-11-01', end: '2026-11-30',
  })
  expect(detail.case.attendance).toMatchObject({
    validDays: 2, missingDates: ['2026-11-02', '2026-11-05'], employee: '唐兵',
  })
  expect(detail.case.manual.missingAttendanceDays).toBeUndefined()
  expect('missingAttendanceDays' in detail.facts).toBe(false)
})
