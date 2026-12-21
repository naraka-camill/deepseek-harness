/** Browser entry: contribute the CAD door quotation page and its left-sidebar entry. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { CadPanelIcon } from './cad/CadPanelIcon.tsx'
import { CadWorkbenchPage } from './cad/CadWorkbenchPage.tsx'
import { CAD_LOCALE_NAMESPACE, CAD_PANEL_ID } from './constants.ts'
import { de, en, es, fr, ja, pt, ru, zh } from './locales.ts'

/** Services needed to register the workbench copy, page, and sidebar launcher. */
export const inject = ['slots', 'locale']

/**
 * Register the workbench dictionary, its keyed main page, and the left-sidebar entry that selects it.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(CAD_LOCALE_NAMESPACE, { en, zh, ja, es, fr, de, ru, pt }), 'ui-cad-quotation: dictionaries')
  const t = ctx.locale.bind(CAD_LOCALE_NAMESPACE)
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: CAD_PANEL_ID,
    locale: CAD_LOCALE_NAMESPACE,
  }, CadWorkbenchPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: CAD_PANEL_ID,
    order: 5,
    label: () => t('panel.label'),
    locale: CAD_LOCALE_NAMESPACE,
  }, CadPanelIcon))
}
