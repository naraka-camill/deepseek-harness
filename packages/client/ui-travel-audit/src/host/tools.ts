/** Agent-facing travel audit workbench tool over the same durable store as the HTTP workbench. */
import { readFileSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { TRAVEL_AUDIT_MAX_FILE_BYTES } from '../shared.ts'
import type { TravelAuditRun } from '../domain.ts'
import { TravelExtractError } from './extract.ts'
import { TravelAuditError, TravelAuditNotFound, type TravelAuditStore } from './store.ts'

const OUTPUT = {
  schema: { type: 'string' } as const,
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

function runSummary(run: TravelAuditRun): Record<string, unknown> {
  return {
    runId: run.id, caseId: run.caseId, conclusion: run.conclusion, createdAt: run.createdAt,
    claimedTotal: run.claimedTotal, estimatedAdjustment: run.estimatedAdjustment,
    estimatedPayable: run.estimatedPayable, inputDigest: run.inputDigest, outputDigest: run.outputDigest,
    findings: { fail: run.findings.filter(item => item.status === 'fail').length,
      manual: run.findings.filter(item => item.status === 'manual').length,
      pass: run.findings.filter(item => item.status === 'pass').length },
  }
}

function failure(error: unknown): string {
  if (error instanceof TravelAuditNotFound) return JSON.stringify({ ok: false, error: `${error.kind}-not-found` })
  if (error instanceof TravelAuditError || error instanceof TravelExtractError) return JSON.stringify({ ok: false, error: error.code })
  return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'travel-audit-failed' })
}

/**
 * Register the travel audit tool. It reads and edits the same cases and standards as the workbench.
 * @param ctx - plugin context with the tool registry.
 * @param store - durable travel audit store.
 */
export function registerTravelAuditTools(ctx: Context, store: TravelAuditStore): void {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'travel_audit',
    host: 'independent',
    description: 'Read and run the deterministic travel-expense reimbursement audit workbench. list_cases returns summaries; create_case starts a case; import_directory loads a local folder of XLSX/PDF/image attachments and extracts claim/invoice facts; set_standard imports the mileage/accommodation subsidy workbook; get_case returns extracted claim facts, invoices, and the matched standard row; run_audit executes the fixed versioned rules and returns pass/fail/manual findings with evidence; list_runs and get_run read immutable run history. Rules and manual overrides are never chosen by the model.',
    parameters: {
      action: {
        type: 'string', required: true,
        enum: ['list_cases', 'create_case', 'import_directory', 'set_standard', 'get_case', 'run_audit', 'list_runs', 'get_run'],
        description: 'Operation to perform.',
      },
      caseId: { type: 'string', description: 'Case id from list_cases or create_case.' },
      runId: { type: 'string', description: 'Run id from run_audit or list_runs for get_run.' },
      name: { type: 'string', description: 'Case name for create_case.' },
      applicant: { type: 'string', description: 'Applicant name for create_case.' },
      directory: { type: 'string', description: 'Absolute directory path of extracted reimbursement attachments for import_directory.' },
      filePath: { type: 'string', description: 'Absolute path of the reimbursement standard .xlsx for set_standard.' },
    },
    output: OUTPUT,
    async execute(args) {
      try {
        await Promise.resolve()
        if (args.action === 'list_cases') return JSON.stringify({ ok: true, cases: store.listCases() })
        if (args.action === 'create_case') {
          const detail = store.createCase({
            ...(args.name === undefined ? {} : { name: args.name }),
            ...(args.applicant === undefined ? {} : { applicant: args.applicant }),
          })
          return JSON.stringify({ ok: true, caseId: detail.case.id, detail })
        }
        if (args.action === 'set_standard') {
          if (args.filePath === undefined) return JSON.stringify({ ok: false, error: 'filePath is required' })
          const path = resolve(args.filePath)
          if (!/\.xlsx$/iu.test(path)) return JSON.stringify({ ok: false, error: 'unsupported-file' })
          try {
            if (!statSync(path).isFile()) return JSON.stringify({ ok: false, error: 'file-not-regular' })
            if (statSync(path).size > TRAVEL_AUDIT_MAX_FILE_BYTES) return JSON.stringify({ ok: false, error: 'file-too-large' })
          } catch { return JSON.stringify({ ok: false, error: 'file-unreadable' }) }
          const snapshot = await store.setStandard(basename(path), new Uint8Array(readFileSync(path)))
          return JSON.stringify({ ok: true, standard: {
            fileName: snapshot.fileName, importedAt: snapshot.importedAt, digest: snapshot.digest,
            rowCount: snapshot.rows.length, generalRuleCount: snapshot.generalRules.length,
          } })
        }
        if (args.action === 'get_run') {
          if (args.runId === undefined) return JSON.stringify({ ok: false, error: 'runId is required' })
          const run = store.getRun(args.runId)
          return JSON.stringify(run === undefined ? { ok: false, error: 'run-not-found' } : { ok: true, run })
        }
        if (args.caseId === undefined) return JSON.stringify({ ok: false, error: 'caseId is required' })
        if (args.action === 'get_case') {
          const detail = store.getCase(args.caseId)
          return JSON.stringify(detail === undefined ? { ok: false, error: 'case-not-found' } : { ok: true, detail })
        }
        if (args.action === 'import_directory') {
          if (args.directory === undefined) return JSON.stringify({ ok: false, error: 'directory is required' })
          const result = await store.importDirectory(args.caseId, resolve(args.directory))
          return JSON.stringify({ ok: true, ...result })
        }
        if (args.action === 'list_runs') {
          const runs = store.listRuns(args.caseId).slice(0, 20).map(runSummary)
          return JSON.stringify({ ok: true, runs })
        }
        const run = store.runAudit(args.caseId)
        return JSON.stringify({ ok: true, run })
      } catch (error) {
        return failure(error)
      }
    },
  })), 'ui-travel-audit: agent tool')
}
