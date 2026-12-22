/** Receipt-and-check glyph shared by the sidebar entry and the workbench blank state. */
import type { ReactNode } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Draw the receipt mark at a given edge length.
 * @param props.size - square edge length in pixels.
 * @returns the decorative SVG mark.
 */
export function TravelGlyph({ size }: { size: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M3 2.25h10v11.5l-1.67-1-1.66 1-1.67-1-1.67 1-1.66-1L3 13.75V2.25Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M5.2 6.4l1.6 1.6 3.3-3.3" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M5.2 10.1h5.6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  )
}

/**
 * Render the sidebar entry icon at the size the sidebar requests.
 * @param props - the sidebar's icon share.
 * @returns the decorative receipt icon.
 */
export function TravelPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <TravelGlyph size={size} />
}
