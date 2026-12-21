/** Append readable quotation TEXT entities to the model-space section of an ASCII DXF drawing. */
import type { CadDoorPoint, CadViewBox } from '../domain.ts'

/** One door line's label and the normalized insertion anchors where it should be placed. */
export interface CadDxfLabelTarget {
  readonly text: string
  readonly anchors: readonly CadDoorPoint[]
}

/** Inputs for one annotation pass. */
export interface CadDxfAnnotationInput {
  readonly viewBox: CadViewBox | null
  readonly targets: readonly CadDxfLabelTarget[]
  readonly summary: readonly string[]
}

/** Result of appending entities without changing any original drawing entity. */
export interface CadDxfAnnotationResult {
  readonly text: string
  readonly textCount: number
  /** Door labels that could not be placed because the drawing had no usable anchors. */
  readonly unplaced: number
}

function cleanText(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, 200)
}

function textEntity(text: string, x: number, y: number, height: number): string[] {
  return ['0', 'TEXT', '8', 'CAD-QUOTATION', '10', String(x), '20', String(y), '30', '0', '40', String(height), '1', cleanText(text)]
}

/**
 * Find the end of the ENTITIES section and insert TEXT entities before its ENDSEC marker.
 * The original bytes of every existing line are preserved; only new lines are inserted.
 * @param source - decoded ASCII DXF source.
 * @param input - labels, normalized anchors, and summary lines.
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
  let unplaced = 0
  let textCount = 0
  const box = input.viewBox
  const textHeight = box === null ? 20 : Math.max(1, box[3] * 0.006)
  if (box !== null) {
    for (const target of input.targets) {
      if (target.anchors.length === 0) { unplaced++; continue }
      for (const anchor of target.anchors) {
        const x = box[0] + anchor[0] * box[2] + box[2] * 0.004
        const y = -box[1] - anchor[1] * box[3] + box[3] * 0.004
        added.push(...textEntity(target.text, x, y, textHeight))
        textCount++
      }
    }
    const summaryX = box[0]
    const firstSummaryY = -box[1] - box[3] - textHeight * 1.8
    input.summary.forEach((line, index) => {
      added.push(...textEntity(line, summaryX, firstSummaryY - index * textHeight * 1.4, textHeight))
      textCount++
    })
  } else {
    unplaced = input.targets.filter(target => target.anchors.length === 0).length
  }
  if (added.length === 0) return { text: source, textCount: 0, unplaced }
  const inserted = added.join(newline)
  lines.splice(insertAt, 0, inserted)
  return {
    text: lines.join(newline),
    textCount,
    unplaced,
  }
}
