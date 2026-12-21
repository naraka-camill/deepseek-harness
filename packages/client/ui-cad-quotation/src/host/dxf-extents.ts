/** Read the drawing extents recorded in a DXF header for fitting the SVG preview. */
import type { CadDoorReport } from '../client/cad/types.ts'

/** Drawing-space rectangular extents in DXF coordinates. */
export interface CadExtents {
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
}

/**
 * Read `$EXTMIN` and `$EXTMAX` from decoded DXF text.
 * @param text - UTF-8 decoded DXF text.
 * @returns finite, non-degenerate extents, or null when the header does not provide them.
 */
export function readDxfExtents(text: string): CadExtents | null {
  const lines = text.split(/\r?\n/)
  let variable: string | null = null
  let minX: number | undefined
  let minY: number | undefined
  let maxX: number | undefined
  let maxY: number | undefined
  for (let index = 0; index + 1 < lines.length; index += 2) {
    const code = Number(lines[index]?.trim())
    const value = lines[index + 1]?.trim() ?? ''
    if (code === 9) {
      variable = value.toUpperCase()
      continue
    }
    if (variable === '$EXTMIN') {
      if (code === 10) minX = Number(value)
      if (code === 20) minY = Number(value)
    } else if (variable === '$EXTMAX') {
      if (code === 10) maxX = Number(value)
      if (code === 20) maxY = Number(value)
    }
  }
  if (minX === undefined || minY === undefined || maxX === undefined || maxY === undefined) return null
  if (![...[minX, minY, maxX, maxY]].every(Number.isFinite) || maxX <= minX || maxY <= minY) return null
  return { minX, minY, maxX, maxY }
}

/**
 * Convert DXF header extents into the padded SVG-style viewBox used for door anchor normalization.
 * @param extents - finite drawing extents.
 * @returns a viewBox tuple matching the preview crop.
 */
export function viewBoxFromExtents(extents: CadExtents): readonly [number, number, number, number] {
  const width = extents.maxX - extents.minX
  const height = extents.maxY - extents.minY
  const padX = width * 0.03
  const padY = height * 0.03
  return [extents.minX - padX, -(extents.maxY + padY), width + 2 * padX, height + 2 * padY]
}

/**
 * Build a usable drawing viewBox from extracted door insertion points when the header has no extents.
 * This is especially important for small DXF files that omit $EXTMIN/$EXTMAX.
 * @param report - parsed door report with insertion coordinates.
 * @returns a padded viewBox, or null when there are no usable coordinates.
 */
export function viewBoxFromReport(report: CadDoorReport): readonly [number, number, number, number] | null {
  const points = report.instances.filter(instance => instance.x !== null && instance.y !== null)
  if (points.length === 0) return null
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const point of points) {
    const x = point.x as number
    const y = point.y as number
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  if (![minX, maxX, minY, maxY].every(Number.isFinite)) return null
  const width = Math.max(maxX - minX, 600)
  const height = Math.max(maxY - minY, 600)
  const padX = width * 0.05
  const padY = height * 0.05
  return [minX - padX, -(maxY + padY), width + 2 * padX, height + 2 * padY]
}
