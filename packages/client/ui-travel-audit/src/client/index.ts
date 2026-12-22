/** Browser entry: contribute the travel audit page and its left-sidebar entry. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { TRAVEL_AUDIT_LOCALE_NAMESPACE, TRAVEL_AUDIT_PANEL_ID, TRAVEL_AUDIT_PANEL_ORDER } from './constants.ts'
import { en, zh } from './locales.ts'
import { TravelPanelIcon } from './TravelPanelIcon.tsx'
import { TravelWorkbenchPage } from './travel/TravelWorkbenchPage.tsx'

/** Services needed to register the workbench copy, page, and sidebar launcher. */
export const inject = ['slots', 'locale', 'uiWorkspace']

/**
 * Register the workbench dictionaries, its keyed main page, and the left-sidebar entry that selects it.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(TRAVEL_AUDIT_LOCALE_NAMESPACE, { en, zh }), 'ui-travel-audit: dictionaries')
  const t = ctx.locale.bind(TRAVEL_AUDIT_LOCALE_NAMESPACE)
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: TRAVEL_AUDIT_PANEL_ID,
    locale: TRAVEL_AUDIT_LOCALE_NAMESPACE,
    inject: () => ({ pickDirectory: () => ctx.uiWorkspace.pickDirectory() }),
  }, TravelWorkbenchPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: TRAVEL_AUDIT_PANEL_ID,
    order: TRAVEL_AUDIT_PANEL_ORDER,
    label: () => t('panel.label'),
    locale: TRAVEL_AUDIT_LOCALE_NAMESPACE,
  }, TravelPanelIcon))
}
