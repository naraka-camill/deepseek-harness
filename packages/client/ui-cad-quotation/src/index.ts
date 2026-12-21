/** Host half: CAD quotation persistence API plus the legacy DWG preview route. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CadDwgReader, CadDwgReadError } from './host/dwg-reader.ts'
import { handleCadQuotationApi, sendJson } from './host/api.ts'
import { CadQuotationStore } from './host/store.ts'
import { registerCadQuotationTools } from './host/tools.ts'
import { CAD_API_PREFIX, CAD_DWG_READ_PATH, CAD_MAX_FILE_BYTES } from './shared.ts'

/** The CAD tools work in every profile; the HTTP workbench routes mount when a Web server is present. */
export const inject = ['tools']

/**
 * Register the owner-only quotation API and the legacy DWG preview route.
 * @param ctx - host plugin context.
 */
export function apply(ctx: Context): void {
  const reader = new CadDwgReader()
  const store = new CadQuotationStore(cadQuotationDirectory())
  registerCadQuotationTools(ctx, store, reader)
  ctx.inject(['webServer'], (webCtx) => {
    const server = webCtx.webServer
    webCtx.effect(() => server.register({
      kind: 'prefix',
      path: CAD_API_PREFIX,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (peer?.principal.kind !== 'owner') { sendFailure(res, 403, 'forbidden'); return }
        await handleCadQuotationApi(req, res, store, reader, {
          warn: (message, error) => { ctx.logger.warn(message, error) },
        })
      },
    }), 'ui-cad-quotation: quotation API')
    webCtx.effect(() => server.register({
      kind: 'exact',
      path: CAD_DWG_READ_PATH,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (peer?.principal.kind !== 'owner') { sendFailure(res, 403, 'forbidden'); return }
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST')
          sendFailure(res, 405, 'method-not-allowed')
          return
        }
        const bytes = await readBoundedBytes(req, CAD_MAX_FILE_BYTES)
        if (bytes === null) { sendFailure(res, 413, 'too-large'); return }
        if (bytes.byteLength === 0) { sendFailure(res, 400, 'bad-request'); return }
        try {
          const result = await reader.read(bytes)
          sendJson(res, 200, { ok: true, report: result.report, svg: result.svg })
        } catch (error) {
          ctx.logger.warn('ui-cad-quotation: DWG read failed', error)
          if (error instanceof CadDwgReadError) sendFailure(res, 422, error.code)
          else sendFailure(res, 500, 'internal-error')
        }
      },
    }), 'ui-cad-quotation: DWG read route')
  })
}

function sendFailure(res: ServerResponse, status: number, code: string): void {
  sendJson(res, status, { ok: false, code })
}

/** Collect a bounded binary request body; null past the ceiling after draining the socket. */
async function readBoundedBytes(req: IncomingMessage, limit: number): Promise<Uint8Array | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    if (size > limit) { req.resume(); return null }
    chunks.push(chunk)
  }
  return new Uint8Array(Buffer.concat(chunks, size))
}
/** Resolve the durable CAD quotation directory from the DeepSeek Harness home. */
function cadQuotationDirectory(): string {
  const configured = process.env.DSH_HOME?.trim()
  const home = configured === undefined || configured === '' ? join(homedir(), '.dsh') : configured
  return join(home, 'cad-quotation')
}
