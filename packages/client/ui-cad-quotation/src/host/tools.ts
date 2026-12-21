/** Agent-facing CAD quotation and deterministic workflow tools. */
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { decodeCadText, parseDxfDoors } from '../client/cad/parser.ts'
import { CAD_MAX_FILE_BYTES } from '../shared.ts'
import type { CadDoorStatus } from '../domain.ts'
import { CadQuotationApiError, parseDoorDraft, parseQuoteSettings } from './api.ts'
import type { CadDwgReader } from './dwg-reader.ts'
import { readDxfExtents, viewBoxFromExtents, viewBoxFromReport } from './dxf-extents.ts'
import { CadQuotationNotFound, type CadQuotationStore } from './store.ts'
import { CadWorkflowError, runCadQuoteWorkflow } from './workflow-engine.ts'
import type { CadWorkflowOptions } from '../workflow.ts'

const OUTPUT = {
  schema: { type: 'string' } as const,
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

function statusValue(value: unknown): CadDoorStatus | null {
  return value === 'pending' || value === 'confirmed' || value === 'ignored' ? value : null
}

function importFormat(fileName: string): 'dxf' | 'dwg' | null {
  if (/\.dwg$/i.test(fileName)) return 'dwg'
  if (/\.dxf$/i.test(fileName)) return 'dxf'
  return null
}

function definedFields(args: Record<string, unknown>, names: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const name of names) if (args[name] !== undefined) result[name] = args[name]
  return result
}

function workflowOptions(args: {
  autoConfirm?: boolean
  annotate?: boolean
  taxRatePct?: number
  discountPct?: number
  installationPerDoor?: number
}): Partial<CadWorkflowOptions> {
  const options: { autoConfirm?: boolean; annotate?: boolean; taxRatePct?: number; discountPct?: number; installationPerDoor?: number } = {}
  if (args.autoConfirm !== undefined) options.autoConfirm = args.autoConfirm
  if (args.annotate !== undefined) options.annotate = args.annotate
  if (args.taxRatePct !== undefined) options.taxRatePct = args.taxRatePct
  if (args.discountPct !== undefined) options.discountPct = args.discountPct
  if (args.installationPerDoor !== undefined) options.installationPerDoor = args.installationPerDoor
  return options
}

function runSummary(run: ReturnType<typeof runCadQuoteWorkflow>): Record<string, unknown> {
  return {
    runId: run.id, caseId: run.caseId, status: run.status, createdAt: run.createdAt,
    inputDigest: run.inputDigest, outputDigest: run.outputDigest, total: run.totals.total,
    lineCount: run.lines.length, issueCount: run.issues.length, annotationAvailable: run.annotation.available,
  }
}

/**
 * Register the CAD quotation and deterministic workflow tools used by the CAD quotation Agent.
 * The workbench calls the same store over HTTP; these tools never import preview SVG into model context.
 * @param ctx - plugin context with the tool registry.
 * @param store - durable quotation store.
 * @param reader - optional DWG reader used by import_drawing for .dwg files.
 */
export function registerCadQuotationTools(ctx: Context, store: CadQuotationStore, reader?: CadDwgReader): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'cad_quotation',
    host: 'independent',
    description: 'Read and edit saved CAD door quotation cases. list_cases returns summaries; create_case creates one; import_drawing reads a local .dxf or .dwg file into a case and extracts door rows; get_case returns door lines and computed quote; add_manual_door adds an unconfirmed line; update_door edits dimensions, quantity, price, note or review status; delete_door removes a line; update_quote_settings changes quote inputs. Only confirmed doors enter the quote. For the fixed parse→classify→price→annotate pipeline use cad_quote_workflow.',
    parameters: {
      action: {
        type: 'string', required: true,
        enum: ['list_cases', 'create_case', 'import_drawing', 'get_case', 'add_manual_door', 'update_door', 'delete_door', 'set_door_status', 'update_quote_settings'],
        description: 'Operation to perform.',
      },
      caseId: { type: 'string', description: 'Case id returned by list_cases or create_case.' },
      doorId: { type: 'string', description: 'Door line id from get_case for update, delete, or status operations.' },
      name: { type: 'string', description: 'New quote name for create_case.' },
      customer: { type: 'string', description: 'Optional customer name for create_case.' },
      filePath: { type: 'string', description: 'Absolute path of a local .dxf or .dwg file for import_drawing.' },
      type: { type: 'string', description: 'Door model or block name for add_manual_door or update_door.' },
      widthMm: { type: 'number', description: 'Door opening width in millimetres.' },
      heightMm: { type: 'number', description: 'Door opening height in millimetres.' },
      quantity: { type: 'number', description: 'Positive whole-number quantity.' },
      unitPrice: { type: 'number', description: 'Unit price in CNY.' },
      status: { type: 'string', enum: ['pending', 'confirmed', 'ignored'], description: 'Review state.' },
      taxRatePct: { type: 'number', description: 'Tax rate from 0 to 100.' },
      discountPct: { type: 'number', description: 'Discount from 0 to 100.' },
      installationPerDoor: { type: 'number', description: 'Installation charge per door in CNY.' },
      remark: { type: 'string', description: 'Quote note for update_quote_settings.' },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        await Promise.resolve()
        if (args.action === 'list_cases') return JSON.stringify({ ok: true, cases: store.listCases() })
        if (args.action === 'create_case') {
          const created = store.createCase({
            ...(args.name === undefined ? {} : { name: args.name }),
            ...(args.customer === undefined ? {} : { customer: args.customer }),
          })
          return JSON.stringify({ ok: true, caseId: created.id, case: created })
        }
        if (args.caseId === undefined) return JSON.stringify({ ok: false, error: 'caseId is required' })
        if (args.action === 'get_case') {
          const detail = store.getCase(args.caseId)
          return JSON.stringify(detail === undefined ? { ok: false, error: 'case-not-found' } : { ok: true, case: detail.case, quote: detail.quote })
        }
        if (args.action === 'import_drawing') {
          if (args.filePath === undefined) return JSON.stringify({ ok: false, error: 'filePath is required' })
          const path = resolve(args.filePath)
          const format = importFormat(path)
          if (format === null) return JSON.stringify({ ok: false, error: 'unsupported-file' })
          let bytes: Uint8Array
          try {
            if (!statSync(path).isFile()) return JSON.stringify({ ok: false, error: 'file-not-regular' })
            if (statSync(path).size > CAD_MAX_FILE_BYTES) return JSON.stringify({ ok: false, error: 'too-large' })
            bytes = new Uint8Array(readFileSync(path))
          } catch {
            return JSON.stringify({ ok: false, error: 'file-unreadable' })
          }
          const fileName = path.replace(/^.*[\\/]/, '')
          let report: ReturnType<typeof parseDxfDoors> | null = null
          let svg: string | null = null
          let dxfText: string | null = null
          let viewBox: readonly [number, number, number, number] | null = null
          if (format === 'dwg') {
            if (reader === undefined) return JSON.stringify({ ok: false, error: 'dwg-reader-unavailable' })
            const result = await reader.read(bytes)
            report = result.report
            svg = result.svg
            dxfText = result.dxfText
          } else {
            dxfText = decodeCadText(bytes)
            report = parseDxfDoors(dxfText)
            const extents = readDxfExtents(dxfText)
            if (extents !== null) viewBox = viewBoxFromExtents(extents)
            else viewBox = viewBoxFromReport(report)
          }
          store.saveDrawing(args.caseId, {
            fileName, fileSize: bytes.byteLength, format, report, svg, sourceBytes: bytes, dxfText,
            ...(viewBox === null ? {} : { viewBox }),
          })
          const detail = store.getCase(args.caseId)
          return JSON.stringify(detail === undefined ? { ok: false, error: 'case-not-found' } : { ok: true, case: detail.case, quote: detail.quote })
        }
        if (args.action === 'add_manual_door') {
          if (args.type === undefined) return JSON.stringify({ ok: false, error: 'type is required' })
          const draft = parseDoorDraft({
            ...definedFields(args as Record<string, unknown>, ['type', 'widthMm', 'heightMm', 'quantity', 'unitPrice']),
            status: 'pending', source: 'manual', confidence: 'manual', note: 'agent',
          })
          const added = store.addDoor(args.caseId, draft)
          const detail = store.getCase(args.caseId)
          return JSON.stringify(detail === undefined ? { ok: false, error: 'case-not-found' } : { ok: true, doorId: added.doorId, case: detail.case, quote: detail.quote })
        }
        if (args.action === 'update_door') {
          if (args.doorId === undefined) return JSON.stringify({ ok: false, error: 'doorId is required' })
          const draft = parseDoorDraft(definedFields(args as Record<string, unknown>, ['type', 'widthMm', 'heightMm', 'quantity', 'unitPrice', 'status', 'note']))
          store.updateDoor(args.caseId, args.doorId, draft)
          const detail = store.getCase(args.caseId)
          return JSON.stringify(detail === undefined ? { ok: false, error: 'case-not-found' } : { ok: true, case: detail.case, quote: detail.quote })
        }
        if (args.action === 'delete_door') {
          if (args.doorId === undefined) return JSON.stringify({ ok: false, error: 'doorId is required' })
          store.deleteDoor(args.caseId, args.doorId)
          const detail = store.getCase(args.caseId)
          return JSON.stringify(detail === undefined ? { ok: false, error: 'case-not-found' } : { ok: true, case: detail.case, quote: detail.quote })
        }
        if (args.action === 'set_door_status') {
          const status = statusValue(args.status)
          if (args.doorId === undefined || status === null) return JSON.stringify({ ok: false, error: 'doorId and valid status are required' })
          store.updateDoor(args.caseId, args.doorId, { status })
          const detail = store.getCase(args.caseId)
          return JSON.stringify(detail === undefined ? { ok: false, error: 'case-not-found' } : { ok: true, case: detail.case, quote: detail.quote })
        }
        const patch = parseQuoteSettings(definedFields(args as Record<string, unknown>, ['taxRatePct', 'discountPct', 'installationPerDoor', 'remark']))
        store.patchCase(args.caseId, { quoteSettings: patch })
        const detail = store.getCase(args.caseId)
        return JSON.stringify(detail === undefined ? { ok: false, error: 'case-not-found' } : { ok: true, case: detail.case, quote: detail.quote })
      } catch (error) {
        if (error instanceof CadQuotationNotFound) return JSON.stringify({ ok: false, error: 'case-or-door-not-found' })
        if (error instanceof CadQuotationApiError) return JSON.stringify({ ok: false, error: error.code })
        if (error instanceof CadWorkflowError) return JSON.stringify({ ok: false, error: error.code })
        return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'cad-quotation-failed' })
      }
    },
  })), 'ui-cad-quotation: agent tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'cad_quote_workflow',
    host: 'independent',
    description: 'Run the fixed versioned CAD door quotation pipeline for one saved case: snapshot → classify standard/non-standard → price → annotate a new DXF → commit. Same inputs and price book produce the same outputDigest. The instruction may set bounded options such as confirming complete doors, annotation, tax, discount, and installation; models never choose nodes. Use cad_quotation first to create/import a case and inspect its doors.',
    parameters: {
      action: { type: 'string', required: true, enum: ['run', 'list_runs', 'get_run'], description: 'Workflow operation.' },
      caseId: { type: 'string', description: 'Saved case id for run or list_runs.' },
      runId: { type: 'string', description: 'Run id for get_run.' },
      instruction: { type: 'string', description: 'Natural-language options, for example: 确认尺寸完整的门，按标准价报价并标注，税率13%，安装费50元。' },
      autoConfirm: { type: 'boolean', description: 'Explicit override: confirm complete pending doors before pricing.' },
      annotate: { type: 'boolean', description: 'Explicit override: produce an annotated DXF.' },
      taxRatePct: { type: 'number', description: 'Explicit override: tax rate 0–100.' },
      discountPct: { type: 'number', description: 'Explicit override: discount percent 0–100.' },
      installationPerDoor: { type: 'number', description: 'Explicit override: installation fee per door in CNY.' },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        await Promise.resolve()
        if (args.action === 'get_run') {
          if (args.runId === undefined) return JSON.stringify({ ok: false, error: 'runId is required' })
          const run = store.getWorkflowRun(args.runId)
          return JSON.stringify(run === undefined ? { ok: false, error: 'run-not-found' } : { ok: true, run })
        }
        if (args.caseId === undefined) return JSON.stringify({ ok: false, error: 'caseId is required' })
        if (args.action === 'list_runs') {
          const runs = store.listWorkflowRuns(args.caseId)
          return JSON.stringify({ ok: true, runs: runs.slice(0, 20).map(runSummary) })
        }
        const options = workflowOptions(args)
        const run = runCadQuoteWorkflow(store, args.caseId, {
          instruction: args.instruction ?? '', ...(Object.keys(options).length === 0 ? {} : { options }),
        })
        return JSON.stringify({ ok: true, run })
      } catch (error) {
        if (error instanceof CadQuotationNotFound) return JSON.stringify({ ok: false, error: 'case-not-found' })
        if (error instanceof CadWorkflowError) return JSON.stringify({ ok: false, error: error.code })
        return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'cad-workflow-failed' })
      }
    },
  })), 'ui-cad-quotation: deterministic workflow tool')
}
