/** Append readable quotation callouts and leader lines to an ASCII DXF drawing. */
import type { CadViewBox } from '../domain.ts'
import type { CadCalloutLayout, CadCalloutRect } from '../callout-layout.ts'

/** Inputs for one annotation pass. */
export interface CadDxfAnnotationInput {
  readonly viewBox: CadViewBox
  readonly layout: CadCalloutLayout
  readonly summary: readonly string[]
  /** Door rows or instances that could not be represented by an anchor. */
  readonly unplaced?: number
}

/** Result of appending entities without changing any original drawing entity. */
export interface CadDxfAnnotationResult {
  readonly text: string
  readonly textCount: number
  /** Door instances that could not be placed because the drawing had no usable anchors. */
  readonly unplaced: number
}

function cleanText(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, 200)
}

function numberText(value: number): string {
  return String(Math.round(value * 1000) / 1000)
}

function textEntity(text: string, x: number, y: number, height: number): string[] {
  return ['0', 'TEXT', '8', 'CAD-QUOTATION', '10', numberText(x), '20', numberText(y), '30', '0', '40', numberText(height), '1', cleanText(text)]
}

function lineEntity(x1: number, y1: number, x2: number, y2: number): string[] {
  return ['0', 'LINE', '8', 'CAD-QUOTATION', '10', numberText(x1), '20', numberText(y1), '30', '0', '11', numberText(x2), '21', numberText(y2), '31', '0']
}

function rectangleEntities(rect: CadCalloutRect, box: CadViewBox): string[][] {
  const left = box[0] + rect.x * box[2]
  const right = box[0] + (rect.x + rect.width) * box[2]
  const top = -box[1] - rect.y * box[3]
  const bottom = -box[1] - (rect.y + rect.height) * box[3]
  return [
    lineEntity(left, top, right, top), lineEntity(right, top, right, bottom),
    lineEntity(right, bottom, left, bottom), lineEntity(left, bottom, left, top),
  ]
}

/**
 * Find the end of the ENTITIES section and insert callout TEXT, LINE, and box entities before its ENDSEC marker.
 * The original bytes of every existing line are preserved; only new lines are inserted.
 * @param source - decoded ASCII DXF source.
 * @param input - callout layout, viewBox, summary lines, and any unplaced count.
 * @returns annotated DXF, or null when the source has no complete ENTITIES section.
 */
export function annotateDxfText(source: string, input: CadDxfAnnotationInput): CadDxfAnnotationResult | null {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source.split(/\r\n|\n|\r/)
  let inEntities = false
  let insertAt = -1
  for (let index = 0; index + 3 < lines.length; index += 2) {
    const code = lines[index]?.trim()
    const value = lines[index + 1]?.trim() ?? ''
    const nextCode = lines[index + 2]?.trim()
    const nextValue = lines[index + 3]?.trim().toUpperCase() ?? ''
    if (code === '0' && value.toUpperCase() === 'SECTION' && nextCode === '2' && nextValue === 'ENTITIES') {
      inEntities = true
      index += 2
      continue
    }
    if (inEntities && code === '0' && value.toUpperCase() === 'ENDSEC') { insertAt = index; break }
  }
  if (insertAt < 0) return null
  const added: string[] = []
  const box = input.viewBox
  const fontHeight = input.layout.fontWidth * box[2]
  let textCount = 0
  for (const column of input.layout.columns) {
    for (const entity of rectangleEntities(column.box, box)) added.push(...entity)
    for (const label of column.labels) {
      for (const leader of label.leaders) {
        added.push(...lineEntity(
          box[0] + leader.from[0] * box[2], -box[1] - leader.from[1] * box[3],
          box[0] + leader.to[0] * box[2], -box[1] - leader.to[1] * box[3],
        ))
      }
      const x = box[0] + (label.box.x + input.layout.fontWidth * 0.45) * box[2]
      const y = -box[1] - (label.box.y + label.box.height / 2) * box[3] - fontHeight * 0.35
      added.push(...textEntity(label.type, x, y, fontHeight))
      textCount++
    }
  }
  const summaryX = box[0]
  const firstSummaryY = -box[1] - box[3] - fontHeight * 1.8
  input.summary.forEach((line, index) => {
    added.push(...textEntity(line, summaryX, firstSummaryY - index * fontHeight * 1.4, fontHeight))
    textCount++
  })
  if (added.length === 0) return { text: source, textCount: 0, unplaced: input.unplaced ?? 0 }
  const inserted = added.join(newline)
  lines.splice(insertAt, 0, inserted)
  return { text: lines.join(newline), textCount, unplaced: input.unplaced ?? 0 }
}
