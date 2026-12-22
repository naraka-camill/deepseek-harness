/** Host half: travel audit store, deterministic extractor/API routes, and the shared Agent tool. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { handleTravelAuditApi, sendJson } from './host/api.ts'
import { TravelBatchService } from './host/batch.ts'
import { TravelConnectorService } from './host/connectors.ts'
import { TravelAuditStore } from './host/store.ts'
import { TravelWorkspaceService } from './host/workspace.ts'
import { registerTravelAuditTools } from './host/tools.ts'
import { TRAVEL_AUDIT_API_PREFIX } from './shared.ts'

/** The audit tool works in every profile; workbench HTTP routes mount when a Web server is present. */
export const inject = ['tools']

/**
 * Register the owner-only travel audit API and the Agent tool.
 * @param ctx - host plugin context.
 */
export function apply(ctx: Context): void {
  const store = new TravelAuditStore(travelAuditDirectory())
  const connectors = new TravelConnectorService(travelAuditDirectory(), store)
  const workspace = new TravelWorkspaceService(store, travelAuditDirectory())
  const batch = new TravelBatchService(store, connectors, workspace)
  registerTravelAuditTools(ctx, store)
  ctx.inject(['webServer'], (webCtx) => {
    const server = webCtx.webServer
    webCtx.effect(() => server.register({
      kind: 'prefix',
      path: TRAVEL_AUDIT_API_PREFIX,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (peer?.principal.kind !== 'owner') {
          sendJson(res, 403, { ok: false, code: 'forbidden' })
          return
        }
        await handleTravelAuditApi(req, res, store, connectors, batch, workspace, {
          warn: (message, error) => { ctx.logger.warn(message, error) },
        })
      },
    }), 'ui-travel-audit: workbench API')
  })
}

/** Resolve the durable travel audit directory from the DeepSeek Harness home. */
function travelAuditDirectory(): string {
  const configured = process.env.DSH_HOME?.trim()
  const home = configured === undefined || configured === '' ? join(homedir(), '.dsh') : configured
  return join(home, 'travel-audit')
}
