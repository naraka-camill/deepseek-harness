/** Repair drawing text that LibreDWG's SVG converter interpolates without XML escaping. */
import type { CadExtents } from './dxf-extents.ts'

const TEXT_ELEMENT = /<text\b[^>]*>[\s\S]*?<\/text>/g
const INVALID_XML_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g

/**
 * Escape raw drawing text inside `<text>` elements so the preview parses as XML.
 * The converter writes TEXT, MTEXT, and table cell strings verbatim; a dimension such as `8.0<27.5`
 * otherwise turns the whole SVG into a browser parse error. Ampersands and angle brackets are
 * encoded in text content only; numeric attributes and structural markup stay unchanged.
 * @param svg - SVG generated from a DWG database.
 * @returns SVG whose text nodes are valid XML text.
 */
export function repairSvgText(svg: string): string {
  return svg.replace(INVALID_XML_CHAR, '').replace(TEXT_ELEMENT, (element) => {
    const openEnd = element.indexOf('>') + 1
    const closeStart = element.lastIndexOf('</text>')
    const content = element.slice(openEnd, closeStart)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
    return element.slice(0, openEnd) + content + element.slice(closeStart)
  })
}

/**
 * Prepare converter output for the browser preview: escape text, stop text glyphs inheriting the root
 * outline stroke, and render geometry with screen-pixel strokes so large block INSERT scales cannot blow
 * them up into solid blobs.
 * @param svg - SVG generated from a DWG database.
 * @returns a browser-safe preview SVG.
 */
export function prepareSvgPreview(svg: string): string {
  const repaired = repairSvgText(svg)
  const start = repaired.indexOf('<svg')
  if (start === -1) return repaired
  const end = repaired.indexOf('>', start)
  if (end === -1) return repaired
  // The converter's 0.1% stroke is multiplied by large block INSERT scales; keep strokes one screen pixel.
  return `${repaired.slice(0, end + 1)}<style>text{stroke:none}svg *{vector-effect:non-scaling-stroke}svg g{stroke-width:1px}</style>${repaired.slice(end + 1)}`
}

/**
 * Crop the SVG viewBox to the DXF header extents when the converter's computed box is much larger than the drawing.
 * LibreDWG's model-space box can include stray entities far outside the plan; using the header extents gives a useful initial fit.
 * @param svg - browser-safe preview SVG created by {@link prepareSvgPreview}.
 * @param extents - drawing extents from the DXF header.
 * @returns SVG with a padded viewBox around the extents, or the input when it already fits or the values are unusable.
 */
export function fitSvgToExtents(svg: string, extents: CadExtents): string {
  const match = /viewBox="([^"]+)"/.exec(svg)
  if (match?.[1] === undefined) return svg
  const box = match[1].trim().split(/\s+/).map(Number)
  const currentWidth = box[2]
  const currentHeight = box[3]
  if (box.length !== 4 || currentWidth === undefined || currentHeight === undefined) return svg
  if (![currentWidth, currentHeight].every(value => Number.isFinite(value) && value > 0)) return svg
  const width = extents.maxX - extents.minX
  const height = extents.maxY - extents.minY
  if (![width, height].every(value => Number.isFinite(value) && value > 0)) return svg
  if (width * height >= currentWidth * currentHeight * 0.5) return svg
  const padX = width * 0.03
  const padY = height * 0.03
  const viewBox = `${extents.minX - padX} ${-(extents.maxY + padY)} ${width + 2 * padX} ${height + 2 * padY}`
  return `${svg.slice(0, match.index)}viewBox="${viewBox}"${svg.slice(match.index + match[0].length)}`
}
