/**
 * Read door blocks and visible door labels from an ASCII DXF drawing without a CAD kernel.
 *
 * The reader recognises door blocks by name (门 / door / M, FM and related door codes), reads nominal sizes
 * from common two-pair door codes such as M0921 and from door-block ATTRIB values, and aggregates model-space
 * INSERT entities. When visible TEXT or MTEXT labels such as FM1034 exist, those labels take precedence and
 * supply both the type and nominal size. It does not interpret geometry or calculate prices.
 */
import type { CadDoorInstance, CadDoorReport, CadDoorRow, CadDrawingUnit, CadParseErrorCode } from './types.ts'

/** DXF parse failure carrying a stable cause the UI localizes. */
export class CadParseError extends Error {
  /** Stable failure cause. */
  readonly code: CadParseErrorCode
  /**
   * @param code - stable failure cause.
   * @param message - developer-facing diagnostic.
   */
  constructor(code: CadParseErrorCode, message: string) {
    super(message)
    this.name = 'CadParseError'
    this.code = code
  }
}

interface DxfPair {
  readonly code: number
  readonly value: string
}

interface DxfEntity {
  readonly kind: string
  readonly pairs: readonly DxfPair[]
}

interface DoorAttribute {
  readonly tag: string
  readonly value: string
}

interface MutableDoorRow {
  readonly type: string
  readonly widthMm: number | null
  readonly heightMm: number | null
  count: number
  readonly layers: Set<string>
  readonly sizeSource: CadDoorRow['sizeSource']
}

interface DrawingExtents {
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
}

interface DoorLabelCandidate {
  readonly type: string
  readonly widthMm: number
  readonly heightMm: number
  readonly x: number | null
  readonly y: number | null
  readonly tolerance: number
}

const UNIT_BY_CODE: Readonly<Record<number, CadDrawingUnit>> = {
  0: 'unitless', 1: 'in', 2: 'ft', 4: 'mm', 5: 'cm', 6: 'm',
}

const WIDTH_TAGS = new Set(['W', 'WIDTH', 'DOORWIDTH', '宽', '宽度', '门宽', '门洞宽', '门洞宽度', '洞口宽', '洞口宽度'])
const HEIGHT_TAGS = new Set(['H', 'HEIGHT', 'DOORHEIGHT', '高', '高度', '门高', '门洞高', '门洞高度', '洞口高', '洞口高度'])
const DOOR_LABEL_PATTERN = /^(?:MLC|TLM|BYM|FM|LM|YM|JM|DM|SM|DK|M)(?:[甲乙丙丁])?(\d{2})(\d{2})(?:[甲乙丙丁A-Z]|[上下])?$/i

/**
 * Read a DXF text document and aggregate its model-space door blocks or visible door labels.
 * @param text - decoded ASCII DXF text.
 * @returns the door report; empty rows mean no door blocks were recognised.
 * @throws {CadParseError} when the text is not a readable DXF structure.
 */
export function parseDxfDoors(text: string): CadDoorReport {
  const pairs = tokenizeDxf(text)
  const sections = readSections(pairs)
  if (sections.size === 0) {
    throw new CadParseError('not-dxf', 'The file contains no DXF sections')
  }
  const header = readHeader(sections.get('HEADER'))
  const entities = splitEntities(sections.get('ENTITIES') ?? [])
  const rows = new Map<string, MutableDoorRow>()
  const instances: CadDoorInstance[] = []
  let insertCount = 0

  for (let index = 0; index < entities.length; index++) {
    const entity = entityAt(entities, index)
    if (entity.kind !== 'INSERT') continue
    // Paper-space INSERTs (group 67 = 1) belong to layouts and would double-count doors shown in model space.
    if (numberValue(entity, 67) === 1) continue
    insertCount++
    const blockName = stringValue(entity, 2)?.trim() ?? ''
    const layer = stringValue(entity, 8)?.trim() ?? ''
    const attributes: DoorAttribute[] = []
    let next = index + 1
    while (next < entities.length && entityAt(entities, next).kind === 'ATTRIB') {
      const attribute = entityAt(entities, next)
      const tag = stringValue(attribute, 2)?.trim() ?? ''
      const value = stringValue(attribute, 1) ?? ''
      if (tag !== '') attributes.push({ tag, value })
      next++
    }
    if (next < entities.length && entityAt(entities, next).kind === 'SEQEND') next++
    index = next - 1

    if (!isDoorBlockName(blockName)) continue
    const fromName = sizeFromBlockName(blockName)
    const fromAttributes = sizeFromAttributes(attributes, header.unit)
    const widthMm = fromAttributes.widthMm ?? fromName.widthMm
    const heightMm = fromAttributes.heightMm ?? fromName.heightMm
    const sizeSource: CadDoorRow['sizeSource'] = fromAttributes.widthMm !== null || fromAttributes.heightMm !== null
      ? 'attributes'
      : widthMm !== null || heightMm !== null ? 'block-name' : 'none'
    instances.push({
      type: blockName, widthMm, heightMm, layer,
      x: numberValue(entity, 10), y: numberValue(entity, 20),
    })
    const key = `${blockName}\u0000${widthMm ?? ''}\u0000${heightMm ?? ''}`
    const existing = rows.get(key)
    if (existing !== undefined) {
      existing.count++
      if (layer !== '') existing.layers.add(layer)
    } else {
      rows.set(key, {
        type: blockName, widthMm, heightMm, count: 1, sizeSource,
        layers: new Set(layer === '' ? [] : [layer]),
      })
    }
  }

  const aggregated: CadDoorRow[] = [...rows.values()].map(row => ({
    ...row,
    layers: [...row.layers].sort(),
  }))
  // Visible labels take precedence so generic library blocks are not double-counted.
  const labels = readDoorLabels(entities, header.extents)
  const labelled = labels.rows.length > 0
  const resultRows = labelled ? labels.rows : aggregated
  const resultInstances = labelled ? labels.instances : instances
  return {
    dxfVersion: header.dxfVersion,
    unit: header.unit,
    rows: resultRows,
    instances: resultInstances,
    totalDoors: resultRows.reduce((total, row) => total + row.count, 0),
    insertCount,
    unknownSizeTypes: resultRows.filter(row => row.widthMm === null && row.heightMm === null).length,
  }
}

function readDoorLabels(
  entities: readonly DxfEntity[], extents: DrawingExtents | null,
): { rows: CadDoorRow[]; instances: CadDoorInstance[] } {
  const rows = new Map<string, MutableDoorRow>()
  const instances: CadDoorInstance[] = []
  const occupied: DoorLabelCandidate[] = []
  for (const entity of entities) {
    if (entity.kind !== 'TEXT' && entity.kind !== 'MTEXT') continue
    const layer = stringValue(entity, 8)?.trim() ?? ''
    // Generated quotation callouts must not be re-read as door source labels.
    if (layer === 'CAD-QUOTATION') continue
    const raw = entity.kind === 'TEXT'
      ? stringValue(entity, 1) ?? ''
      : entity.pairs.filter(pair => pair.code === 3 || pair.code === 1).map(pair => pair.value).join('')
    const label = parseDoorLabel(raw)
    if (label === null) continue
    const x = numberValue(entity, 10)
    const y = numberValue(entity, 20)
    if (isOutsideExtents(x, y, extents)) continue
    const tolerance = Math.max(1, (numberValue(entity, 40) ?? 0) * 0.1)
    if (x !== null && y !== null && occupied.some(other =>
      other.type === label.type && other.widthMm === label.widthMm && other.heightMm === label.heightMm
      && other.x !== null && other.y !== null && Math.hypot(other.x - x, other.y - y) <= Math.max(tolerance, other.tolerance))) continue
    occupied.push({ ...label, x, y, tolerance })
    instances.push({ ...label, layer, x, y })
    const key = `${label.type}\u0000${label.widthMm}\u0000${label.heightMm}`
    const existing = rows.get(key)
    if (existing !== undefined) {
      existing.count++
      if (layer !== '') existing.layers.add(layer)
    } else {
      rows.set(key, {
        ...label, count: 1, sizeSource: 'label',
        layers: new Set(layer === '' ? [] : [layer]),
      })
    }
  }
  return {
    rows: [...rows.values()].map(row => ({ ...row, layers: [...row.layers].sort() })),
    instances,
  }
}

function parseDoorLabel(raw: string): { type: string; widthMm: number; heightMm: number } | null {
  const type = raw.trim().replace(/\s+/g, '')
  const match = DOOR_LABEL_PATTERN.exec(type)
  if (match === null) return null
  const widthMm = Number(match[1]) * 100
  const heightMm = Number(match[2]) * 100
  if (!Number.isFinite(widthMm) || !Number.isFinite(heightMm)
    || widthMm < 300 || widthMm > 6000 || heightMm < 800 || heightMm > 6000) return null
  return { type, widthMm, heightMm }
}

function isOutsideExtents(x: number | null, y: number | null, extents: DrawingExtents | null): boolean {
  if (extents === null) return false
  return x === null || y === null || x < extents.minX || x > extents.maxX || y < extents.minY || y > extents.maxY
}

/**
 * Inspect a CAD file's bytes and read its door blocks or visible door labels.
 * @param bytes - complete source file contents.
 * @returns the door report.
 * @throws {CadParseError} for empty files, DWG and binary DXF files, or unreadable DXF text.
 */
export function parseCadBytes(bytes: Uint8Array): CadDoorReport {
  if (bytes.length === 0) throw new CadParseError('empty-file', 'The file is empty')
  if (looksLikeDwg(bytes)) {
    throw new CadParseError('dwg-unsupported', 'DWG drawings are not supported directly; export DXF from CAD')
  }
  if (asciiPrefix(bytes, 24).startsWith('AutoCAD Binary DXF')) {
    throw new CadParseError('binary-dxf-unsupported', 'Binary DXF is not supported; export ASCII DXF from CAD')
  }
  const text = decodeCadText(bytes)
  return parseDxfDoors(text)
}

/**
 * Decode DXF bytes as UTF-8, falling back to GB18030 for drawings saved with Chinese Windows code pages.
 * @param bytes - file contents.
 * @returns decoded text without a byte-order mark.
 * @throws {CadParseError} when the bytes carry a binary payload or cannot be decoded.
 */
export function decodeCadText(bytes: Uint8Array): string {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (_notUtf8) {
    try {
      text = new TextDecoder('gb18030').decode(bytes)
    } catch (_notGb18030) {
      throw new CadParseError('invalid-dxf', 'The drawing text could not be decoded')
    }
  }
  text = text.replace(/^\uFEFF/, '')
  if (text.includes('\u0000')) {
    throw new CadParseError('binary-dxf-unsupported', 'The drawing contains binary data')
  }
  return text
}

function tokenizeDxf(text: string): DxfPair[] {
  const lines = text.split(/\r\n|\n|\r/)
  const pairs: DxfPair[] = []
  for (let index = 0; index + 1 < lines.length; index += 2) {
    const rawCode = pairLine(lines, index).trim()
    const code = Number(rawCode)
    if (rawCode === '' || !Number.isInteger(code)) {
      throw new CadParseError('invalid-dxf', `Invalid DXF group code ${JSON.stringify(rawCode)}`)
    }
    pairs.push({ code, value: pairLine(lines, index + 1) })
  }
  if (pairs.length === 0) throw new CadParseError('not-dxf', 'The file contains no DXF group pairs')
  return pairs
}

function readSections(pairs: readonly DxfPair[]): Map<string, DxfPair[]> {
  const sections = new Map<string, DxfPair[]>()
  let index = 0
  while (index < pairs.length) {
    const pair = pairAt(pairs, index)
    if (pair.code !== 0 || pair.value.trim().toUpperCase() !== 'SECTION') { index++; continue }
    const namePair = pairs[index + 1]
    const name = namePair?.code === 2 ? namePair.value.trim().toUpperCase() : ''
    index += 2
    const body: DxfPair[] = []
    while (index < pairs.length) {
      const item = pairAt(pairs, index)
      if (item.code === 0 && item.value.trim().toUpperCase() === 'ENDSEC') { index++; break }
      body.push(item)
      index++
    }
    if (name !== '') sections.set(name, body)
  }
  return sections
}

function readHeader(header: readonly DxfPair[] | undefined): {
  dxfVersion: string | null
  unit: CadDrawingUnit
  extents: DrawingExtents | null
} {
  let variable: string | null = null
  let dxfVersion: string | null = null
  let unitCode = 0
  let minX: number | undefined
  let minY: number | undefined
  let maxX: number | undefined
  let maxY: number | undefined
  for (const pair of header ?? []) {
    if (pair.code === 9) { variable = pair.value.trim().toUpperCase(); continue }
    if (variable === '$ACADVER' && pair.code === 1) dxfVersion = pair.value.trim()
    if (variable === '$INSUNITS' && pair.code === 70) unitCode = Number.parseInt(pair.value.trim(), 10)
    if (variable === '$EXTMIN') {
      if (pair.code === 10) minX = Number(pair.value.trim())
      if (pair.code === 20) minY = Number(pair.value.trim())
    } else if (variable === '$EXTMAX') {
      if (pair.code === 10) maxX = Number(pair.value.trim())
      if (pair.code === 20) maxY = Number(pair.value.trim())
    }
  }
  const extents = minX !== undefined && minY !== undefined && maxX !== undefined && maxY !== undefined
    && [minX, minY, maxX, maxY].every(Number.isFinite) && maxX > minX && maxY > minY
    ? { minX, minY, maxX, maxY }
    : null
  return { dxfVersion, unit: UNIT_BY_CODE[unitCode] ?? 'unknown', extents }
}

function splitEntities(pairs: readonly DxfPair[]): DxfEntity[] {
  const entities: DxfEntity[] = []
  let currentKind: string | null = null
  let current: DxfPair[] = []
  for (const pair of pairs) {
    if (pair.code === 0) {
      if (currentKind !== null) entities.push({ kind: currentKind, pairs: current })
      currentKind = pair.value.trim().toUpperCase()
      current = []
    } else if (currentKind !== null) {
      current.push(pair)
    }
  }
  if (currentKind !== null) entities.push({ kind: currentKind, pairs: current })
  return entities
}

function stringValue(entity: DxfEntity, code: number): string | undefined {
  return entity.pairs.find(pair => pair.code === code)?.value
}

function numberValue(entity: DxfEntity, code: number): number | null {
  const raw = stringValue(entity, code)?.trim()
  if (raw === undefined || raw === '') return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

function looksLikeDwg(bytes: Uint8Array): boolean {
  return /^AC\d{4}$/.test(asciiPrefix(bytes, 6))
}

function asciiPrefix(bytes: Uint8Array, length: number): string {
  const end = Math.min(bytes.length, length)
  let text = ''
  for (const byte of bytes.subarray(0, end)) text += String.fromCharCode(byte)
  return text
}

function entityAt(entities: readonly DxfEntity[], index: number): DxfEntity {
  const entity = entities[index]
  if (entity === undefined) throw new CadParseError('invalid-dxf', 'Unexpected end of DXF entities')
  return entity
}

function pairAt(pairs: readonly DxfPair[], index: number): DxfPair {
  const pair = pairs[index]
  if (pair === undefined) throw new CadParseError('invalid-dxf', 'Unexpected end of DXF group pairs')
  return pair
}

function pairLine(lines: readonly string[], index: number): string {
  const line = lines[index]
  if (line === undefined) throw new CadParseError('invalid-dxf', 'Unexpected end of DXF text')
  return line
}

function isDoorBlockName(raw: string): boolean {
  const name = raw.trim()
  if (name === '') return false
  if (name.includes('门') || /door/i.test(name)) return true
  return /^(?:F?M|JM|DM|TLM|BYM|SM|DK)[-_ ]?\d/i.test(name)
}

function sizeFromBlockName(name: string): { widthMm: number | null; heightMm: number | null } {
  const explicit = /(\d{3,4})\s*[x×*]\s*(\d{3,4})/i.exec(name)
  if (explicit !== null) {
    const widthMm = Number(explicit[1])
    const heightMm = Number(explicit[2])
    if (isPlausible(widthMm, heightMm)) return { widthMm, heightMm }
  }
  const code = /(?:^|[^0-9])(\d{2})(\d{2})(?=$|[^0-9])/.exec(name)
  if (code !== null) {
    const widthMm = Number(code[1]) * 100
    const heightMm = Number(code[2]) * 100
    if (isPlausible(widthMm, heightMm)) return { widthMm, heightMm }
  }
  const millimetres = /(?:^|[^0-9])(\d{3,4})(?=$|[^0-9])/.exec(name)
  if (millimetres !== null) {
    const widthMm = Number(millimetres[1])
    if (widthMm >= 300 && widthMm <= 3000) return { widthMm, heightMm: null }
  }
  return { widthMm: null, heightMm: null }
}

function isPlausible(widthMm: number, heightMm: number): boolean {
  return widthMm >= 300 && widthMm <= 3000 && heightMm >= 800 && heightMm <= 4500
}

function sizeFromAttributes(
  attributes: readonly DoorAttribute[], unit: CadDrawingUnit,
): { widthMm: number | null; heightMm: number | null } {
  let widthMm: number | null = null
  let heightMm: number | null = null
  for (const attribute of attributes) {
    const tag = attribute.tag.toUpperCase().replace(/[\s_-]+/g, '')
    if (widthMm === null && WIDTH_TAGS.has(tag)) widthMm = millimetres(attribute.value, unit)
    else if (heightMm === null && HEIGHT_TAGS.has(tag)) heightMm = millimetres(attribute.value, unit)
  }
  return { widthMm, heightMm }
}

function unitFactor(unit: CadDrawingUnit): number {
  switch (unit) {
    case 'mm': case 'unitless': case 'unknown': return 1
    case 'cm': return 10
    case 'm': return 1000
    case 'in': return 25.4
    case 'ft': return 304.8
  }
}

function millimetres(raw: string, unit: CadDrawingUnit): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(mm|cm|m)?\s*$/i.exec(raw)
  if (match === null) return null
  const suffix = match[2]?.toLowerCase()
  const value = Number(match[1]) * (suffix === undefined ? unitFactor(unit) : suffix === 'm' ? 1000 : suffix === 'cm' ? 10 : 1)
  if (!Number.isFinite(value)) return null
  const rounded = Math.round(value)
  return rounded > 0 ? rounded : null
}
