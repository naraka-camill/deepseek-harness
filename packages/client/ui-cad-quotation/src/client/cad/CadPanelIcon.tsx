/** Door-swing plan glyph shared by the sidebar entry and the workbench heading. */
import type { ReactNode } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Draw the door-swing plan mark at a given edge length.
 * @param props.size - square edge length in pixels.
 * @returns the decorative SVG mark.
 */
export function CadGlyph({ size }: { size: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M2.5 13.25h11" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
      <path d="M3.5 13.25V4.25" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
      <path d="M3.5 4.25a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
      <path d="M3.5 4.25l2.6 8.05" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  )
}

/**
 * Render the sidebar entry icon at the size the sidebar asks for.
 * @param props - the sidebar's icon share.
 * @returns the decorative door-swing icon.
 */
export function CadPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <CadGlyph size={size} />
}
