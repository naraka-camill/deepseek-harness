/** External door type labels, stacked in columns with a leader for every door anchor. */
import type { ReactNode } from 'react'
import clsx from 'clsx'
import type { CadCalloutLayout } from '../../callout-layout.ts'
import css from './CadWorkbenchPage.module.css'

/** Props for the callout overlay inside the drawing stage. */
export interface CadCalloutOverlayProps {
  readonly layout: CadCalloutLayout
  readonly rasterWidth: number
  readonly selectedDoorId: string | null
  readonly onSelect: (doorId: string) => void
}

/**
 * Render outside columns and their leader lines above the drawing image.
 * @param props - callout layout, current raster width, selection, and selection callback.
 * @returns positioned SVG leaders and clickable type labels.
 */
export function CadCalloutOverlay({ layout, rasterWidth, selectedDoorId, onSelect }: CadCalloutOverlayProps): ReactNode {
  const fontPx = layout.fontWidth * rasterWidth
  const leaders = layout.columns.flatMap((column, columnIndex) => column.labels.flatMap((label, labelIndex) =>
    label.leaders.map((leader, leaderIndex) => ({
      key: `${columnIndex}:${labelIndex}:${leaderIndex}`, leader, selected: label.doorId === selectedDoorId,
    }))))
  return (
    <>
      <svg className={css.calloutLeaders} viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
        {leaders.map(item => (
          <line key={item.key} x1={item.leader.from[0]} y1={item.leader.from[1]} x2={item.leader.to[0]} y2={item.leader.to[1]}
            className={clsx(css.calloutLeader, item.selected && css.calloutLeaderSelected)} />
        ))}
      </svg>
      {layout.columns.map((column, columnIndex) => (
        <div key={`column:${columnIndex}`} aria-hidden="true"
          className={clsx(css.calloutColumn, column.labels.some(label => label.doorId === selectedDoorId) && css.calloutColumnSelected)}
          style={{ left: `${column.box.x * 100}%`, top: `${column.box.y * 100}%`, width: `${column.box.width * 100}%`, height: `${column.box.height * 100}%` }} />
      ))}
      {layout.columns.flatMap((column, columnIndex) => column.labels.map((label, labelIndex) => (
        <button key={`callout:${columnIndex}:${labelIndex}`} type="button"
          className={clsx(css.calloutLabel, label.doorId === selectedDoorId && css.calloutLabelSelected)}
          style={{
            left: `${label.box.x * 100}%`, top: `${label.box.y * 100}%`, width: `${label.box.width * 100}%`,
            height: `${label.box.height * 100}%`, fontSize: `${fontPx}px`, paddingLeft: `${fontPx * 0.45}px`,
          }}
          aria-pressed={label.doorId === selectedDoorId} onClick={() => { onSelect(label.doorId) }}>
          {label.type}
        </button>
      )))}
    </>
  )
}
