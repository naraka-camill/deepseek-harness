/** Lay out grouped door callouts outside the individual floor-plan areas. */
import type { CadDoorPoint, CadViewBox } from './domain.ts'

/** One externally placed label text and its leader lines. */
export interface CadCalloutLabel {
  /** Door row selected by clicking the label. */
  readonly doorId: string
  /** Model or annotation code shown in the label. */
  readonly type: string
  /** Label text box in normalized drawing coordinates. */
  readonly box: CadCalloutRect
  /** Leader lines from each represented door anchor to the label box. */
  readonly leaders: readonly CadCalloutLeader[]
}

/** Side of a floor-plan cluster where its callout labels are placed. */
export type CadCalloutSide = 'left' | 'right' | 'top' | 'bottom'

/** A rectangle in normalized viewBox coordinates. */
export interface CadCalloutRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** One straight leader line in normalized viewBox coordinates. */
export interface CadCalloutLeader {
  readonly from: CadDoorPoint
  readonly to: CadDoorPoint
}

/** One vertical stack of type labels and its border rectangle. */
export interface CadCalloutColumn {
  readonly side: CadCalloutSide
  readonly box: CadCalloutRect
  readonly labels: readonly CadCalloutLabel[]
}

/** Door data needed to lay out callouts. */
export interface CadCalloutDoorInput {
  readonly id: string
  readonly type: string
  readonly anchors: readonly CadDoorPoint[]
}

/** Occupancy grid sampled from the rendered preview to keep label boxes off drawing geometry. */
export interface CadCalloutOccupancy {
  readonly columns: number
  readonly rows: number
  readonly cells: Uint8Array
}

/** Complete external-callout layout for a drawing. */
export interface CadCalloutLayout {
  /** Width of the label font as a fraction of the viewBox width. */
  readonly fontWidth: number
  /** Number of inferred floor-plan clusters. */
  readonly planCount: number
  /** Number of door instances included in a label column. */
  readonly placedAnchors: number
  /** Columns in deterministic top-to-bottom, left-to-right order. */
  readonly columns: readonly CadCalloutColumn[]
}

interface LabelPoint {
  readonly doorId: string
  readonly type: string
  readonly x: number
  readonly y: number
}

interface ClusterBounds {
  readonly x0: number
  readonly x1: number
  readonly y0: number
  readonly y1: number
}

const FONT_WIDTH = 0.0085
const BENCHMARK_WIDTH = 360
const CLEARANCE = 0.006

/** Read line, path, circle, and text geometry from a generated preview SVG into a coarse occupancy grid. */
function readSvgOccupancy(svg: string, viewBox: CadViewBox): CadCalloutOccupancy {
  const [ox, oy, width, height] = viewBox
  const columns = BENCHMARK_WIDTH
  const rows = Math.max(120, Math.min(720, Math.round(columns * height / width)))
  const cells = new Uint8Array(columns * rows)
  const mark = (x: number, y: number): void => {
    const column = Math.floor((x - ox) / width * columns)
    const row = Math.floor((-y - oy) / height * rows)
    if (column >= 0 && column < columns && row >= 0 && row < rows) cells[row * columns + column] = 1
  }
  const markSegment = (x1: number, y1: number, x2: number, y2: number): void => {
    const count = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 500))
    for (let index = 0; index <= count; index++) mark(x1 + (x2 - x1) * index / count, y1 + (y2 - y1) * index / count)
  }
  const closing = svg.lastIndexOf('</defs>')
  const body = closing < 0 ? svg : svg.slice(closing + 7)
  for (const match of body.matchAll(/<line\b([^>]*)\/?>/g)) {
    const attributes = attributeMap(match[1] ?? '')
    const x1 = Number(attributes['x1']); const y1 = Number(attributes['y1'])
    const x2 = Number(attributes['x2']); const y2 = Number(attributes['y2'])
    if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2)) markSegment(x1, y1, x2, y2)
  }
  for (const match of body.matchAll(/<path\b([^>]*)\/?>/g)) {
    const d = /\bd="([^"]+)"/.exec(match[1] ?? '')?.[1]
    if (d === undefined) continue
    const tokens = d.match(/[MLZCA]|[-+]?(?:\d*\.)?\d+(?:e[-+]?\d+)?/gi) ?? []
    let index = 0; let command = ''; let x = 0; let y = 0; let startX = 0; let startY = 0
    while (index < tokens.length) {
      const token = tokens[index] ?? ''
      if (/^[MLZCA]$/i.test(token)) { command = token.toUpperCase(); index++; continue }
      if (command === 'M' || command === 'L') {
        const nextX = Number(tokens[index]); const nextY = Number(tokens[index + 1]); index += 2
        if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) break
        if (command === 'M') { x = startX = nextX; y = startY = nextY; command = 'L' } else { markSegment(x, y, nextX, nextY); x = nextX; y = nextY }
      } else if (command === 'A') {
        const values = tokens.slice(index, index + 7).map(Number); index += 7
        const nextX = values[5]; const nextY = values[6]
        if (nextX === undefined || nextY === undefined || !Number.isFinite(nextX) || !Number.isFinite(nextY)) break
        markSegment(x, y, nextX, nextY); x = nextX; y = nextY
      } else if (command === 'C') { index += 6 } else if (command === 'Z') {
        markSegment(x, y, startX, startY); x = startX; y = startY; command = ''
      } else break
    }
  }
  for (const match of body.matchAll(/<circle\b([^>]*)\/?>/g)) {
    const attributes = attributeMap(match[1] ?? '')
    const x = Number(attributes['cx']); const y = Number(attributes['cy']); const radius = Number(attributes['r'])
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(radius)) markSegment(x - radius, y, x + radius, y)
  }
  for (const match of body.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)) {
    const attributes = attributeMap(match[1] ?? '')
    const x = Number(attributes['x']); const y = Number(attributes['y']); const size = Number(attributes['font-size'])
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(size)) {
      markSegment(x, y, x + Math.max(size * (match[2]?.length ?? 1) * 0.55, size), y - size)
    }
  }
  const dilated = new Uint8Array(cells.length)
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    if (cells[row * columns + column] !== 1) continue
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (dx * dx + dy * dy > 5) continue
      const nextColumn = column + dx; const nextRow = row + dy
      if (nextColumn >= 0 && nextColumn < columns && nextRow >= 0 && nextRow < rows) dilated[nextRow * columns + nextColumn] = 1
    }
  }
  return { columns, rows, cells: dilated }
}

function attributeMap(source: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  for (const match of source.matchAll(/([\w:-]+)="([^"]*)"/g)) {
    const name = match[1] ?? ''; const value = match[2] ?? ''
    if (name !== '') attributes[name] = value
  }
  return attributes
}

/**
 * Build a placement occupancy grid from the current preview SVG.
 * @param svg - SVG document returned by the DWG reader.
 * @param viewBox - visible drawing viewBox in DXF coordinates.
 * @returns a dilated occupancy grid used to score callout positions.
 */
export function buildCadCalloutOccupancy(svg: string, viewBox: CadViewBox): CadCalloutOccupancy {
  return readSvgOccupancy(svg, viewBox)
}

/**
 * Group door instances into inferred floor-plan clusters and place type labels outside them.
 * @param doors - current door rows and their normalized door anchors.
 * @param viewBox - visible drawing viewBox.
 * @param occupancy - optional preview geometry occupancy used to keep labels in blank areas.
 * @returns deterministic callout columns with leader endpoints at each door anchor.
 */
export function layoutCadCallouts(
  doors: readonly CadCalloutDoorInput[], viewBox: CadViewBox, occupancy: CadCalloutOccupancy | null = null,
): CadCalloutLayout {
  const [, , width, height] = viewBox
  const points: LabelPoint[] = []
  for (const door of doors) for (const anchor of door.anchors) {
    if (Number.isFinite(anchor[0]) && Number.isFinite(anchor[1]) && anchor[0] >= 0 && anchor[0] <= 1 && anchor[1] >= 0 && anchor[1] <= 1) {
      points.push({ doorId: door.id, type: door.type.trim(), x: anchor[0], y: anchor[1] })
    }
  }
  const clusters = clusterPoints(points, width, height)
  const placed: CadCalloutRect[] = []
  const columns: CadCalloutColumn[] = []
  const fontWidth = FONT_WIDTH
  const fontHeight = fontWidth * width / height
  const paddingX = fontWidth * 0.45
  const paddingY = fontHeight * 0.32
  const gapY = fontHeight * 0.32
  const boxHeight = fontHeight + paddingY * 2
  for (const { points: clusterPointsList, bounds } of clusters) {
    const byType = new Map<string, LabelPoint[]>()
    for (const point of clusterPointsList) {
      const entries = byType.get(point.type) ?? []
      entries.push(point); byType.set(point.type, entries)
    }
    const types = [...byType.keys()]
    const maxLength = Math.max(...types.map(type => type.length), 1)
    const columnWidth = maxLength * fontWidth * 0.58 + paddingX * 2
    const totalHeight = types.length * boxHeight + (types.length - 1) * gapY
    const midX = (bounds.x0 + bounds.x1) / 2
    const midY = (bounds.y0 + bounds.y1) / 2
    let best: { rect: CadCalloutRect; side: CadCalloutSide } | undefined
    let bestScore = Infinity
    const consider = (side: CadCalloutSide, x: number, y: number, distance: number, penalty: number): void => {
      const rect: CadCalloutRect = { x, y, width: columnWidth, height: totalHeight }
      if (rect.x < CLEARANCE || rect.y < CLEARANCE || rect.x + rect.width > 1 - CLEARANCE || rect.y + rect.height > 1 - CLEARANCE) return
      if (placed.some(other => rectanglesOverlap(rect, other, fontWidth * 0.35))) return
      if (points.some(point => !clusterPointsList.includes(point)
        && point.x > rect.x - fontWidth * 0.8 && point.x < rect.x + rect.width + fontWidth * 0.8
        && point.y > rect.y - fontHeight * 1.2 && point.y < rect.y + rect.height + fontHeight * 1.2)) return
      const fill = occupancy === null ? 0 : occupancyRatio(rect, occupancy)
      const score = fill * 30 + penalty + distance * 1.2
      if (score < bestScore) { bestScore = score; best = { rect, side } }
    }
    for (let step = 0; step < 20; step++) {
      const gap = fontWidth * (0.8 + step * 0.7)
      consider('right', bounds.x1 + gap, midY - totalHeight / 2, gap / width, 0)
      consider('left', bounds.x0 - gap - columnWidth, midY - totalHeight / 2, gap / width, 1)
    }
    for (let step = 0; step < 18; step++) {
      const gap = fontHeight * (0.8 + step * 0.8)
      for (let shift = -4; shift <= 4; shift++) {
        const x = midX + shift * 0.02 - columnWidth / 2
        consider('top', x, bounds.y0 - gap - totalHeight, gap / height, 2)
        consider('bottom', x, bounds.y1 + gap, gap / height, 2)
      }
    }
    let placement = best
    if (placement === undefined) {
      const x = clamp(bounds.x1 + fontWidth, CLEARANCE, Math.max(CLEARANCE, 1 - CLEARANCE - columnWidth))
      const y = clamp(midY - totalHeight / 2, CLEARANCE, Math.max(CLEARANCE, 1 - CLEARANCE - totalHeight))
      placement = { rect: { x, y, width: columnWidth, height: totalHeight }, side: 'right' }
    }
    placed.push(placement.rect)
    const verticalSides = placement.side === 'left' || placement.side === 'right'
    const orderedTypes = [...types].sort((left, right) => {
      const leftPoints = byType.get(left) ?? []
      const rightPoints = byType.get(right) ?? []
      const leftValue = median(leftPoints.map(point => verticalSides ? point.y : point.x))
      const rightValue = median(rightPoints.map(point => verticalSides ? point.y : point.x))
      return leftValue - rightValue || left.localeCompare(right, 'en')
    })
    const labels: CadCalloutLabel[] = orderedTypes.map((type, index) => {
      const box: CadCalloutRect = {
        x: placement.rect.x, y: placement.rect.y + index * (boxHeight + gapY), width: columnWidth, height: boxHeight,
      }
      const group = byType.get(type) ?? []
      return {
        doorId: group[0]?.doorId ?? '', type, box,
        leaders: group.map((point): CadCalloutLeader => {
          const from: CadDoorPoint = [point.x, point.y]
          return { from, to: leaderTarget(point.x, point.y, box, placement.side) }
        }),
      }
    })
    columns.push({ side: placement.side, box: placement.rect, labels })
  }
  return { fontWidth, planCount: clusters.length, placedAnchors: points.length, columns }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : sorted[middle] ?? 0
}

function rectanglesOverlap(left: CadCalloutRect, right: CadCalloutRect, margin: number): boolean {
  return left.x - margin < right.x + right.width && left.x + left.width + margin > right.x
    && left.y - margin < right.y + right.height && left.y + left.height + margin > right.y
}
function occupancyRatio(rect: CadCalloutRect, occupancy: CadCalloutOccupancy): number {
  const x0 = Math.max(0, Math.floor(rect.x * occupancy.columns))
  const x1 = Math.min(occupancy.columns, Math.ceil((rect.x + rect.width) * occupancy.columns))
  const y0 = Math.max(0, Math.floor(rect.y * occupancy.rows))
  const y1 = Math.min(occupancy.rows, Math.ceil((rect.y + rect.height) * occupancy.rows))
  let occupied = 0; let total = 0
  for (let row = y0; row < y1; row++) for (let column = x0; column < x1; column++) {
    total++
    if (occupancy.cells[row * occupancy.columns + column] === 1) occupied++
  }
  return total === 0 ? 1 : occupied / total
}
function leaderTarget(x: number, y: number, box: CadCalloutRect, side: CadCalloutSide): CadDoorPoint {
  if (side === 'right') return [box.x, clamp(y, box.y + box.height * 0.18, box.y + box.height * 0.82)]
  if (side === 'left') return [box.x + box.width, clamp(y, box.y + box.height * 0.18, box.y + box.height * 0.82)]
  if (side === 'top') return [clamp(x, box.x + box.width * 0.1, box.x + box.width * 0.9), box.y + box.height]
  return [clamp(x, box.x + box.width * 0.1, box.x + box.width * 0.9), box.y]
}
function clamp(value: number, minimum: number, maximum: number): number { return Math.min(maximum, Math.max(minimum, value)) }
function clusterBounds(points: readonly LabelPoint[]): ClusterBounds {
  return {
    x0: Math.min(...points.map(point => point.x)), x1: Math.max(...points.map(point => point.x)),
    y0: Math.min(...points.map(point => point.y)), y1: Math.max(...points.map(point => point.y)),
  }
}
function clusterPoints(
  points: readonly LabelPoint[], width: number, height: number,
): Array<{ points: LabelPoint[]; bounds: ClusterBounds }> {
  const parents = points.map((_, index) => index)
  const find = (index: number): number => parents[index] === index ? index : (parents[index] = find(parents[index] as number))
  const unite = (left: number, right: number): void => {
    const a = find(left); const b = find(right)
    if (a !== b) parents[b] = a
  }
  const threshold = Math.hypot(width, height) * 0.03
  for (let left = 0; left < points.length; left++) for (let right = left + 1; right < points.length; right++) {
    const a = points[left]; const b = points[right]
    if (a !== undefined && b !== undefined && Math.hypot((a.x - b.x) * width, (a.y - b.y) * height) <= threshold) unite(left, right)
  }
  const groups = new Map<number, LabelPoint[]>()
  for (let index = 0; index < points.length; index++) {
    const root = find(index); const group = groups.get(root) ?? []
    const point = points[index]; if (point !== undefined) group.push(point)
    groups.set(root, group)
  }
  return [...groups.values()].map(group => ({ points: group, bounds: clusterBounds(group) }))
    .sort((left, right) => left.bounds.y0 - right.bounds.y0 || left.bounds.x0 - right.bounds.x0)
}
