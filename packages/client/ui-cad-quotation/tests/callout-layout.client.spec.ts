// @vitest-environment node
/** External callout grouping, label placement, and preview occupancy sampling. */
import { expect, it } from 'vitest'
import { buildCadCalloutOccupancy, layoutCadCallouts } from '../src/callout-layout.ts'

const VIEW: readonly [number, number, number, number] = [0, 0, 1000, 1000]

it('groups same-type doors within a plan and separates distant floor-plan clusters', () => {
  const layout = layoutCadCallouts([
    { id: 'm-doors', type: 'M0921', anchors: [[0.1, 0.2], [0.12, 0.21], [0.5, 0.5]] },
    { id: 'fire-door', type: 'FM1034', anchors: [[0.11, 0.205]] },
  ], VIEW)
  expect(layout.planCount).toBe(2)
  expect(layout.placedAnchors).toBe(4)
  expect(layout.columns).toHaveLength(2)
  expect(layout.columns.map(column => column.labels.map(label => [label.type, label.leaders.length]))).toEqual([
    [['FM1034', 1], ['M0921', 2]],
    [['M0921', 1]],
  ])
  const grouped = layout.columns[0]?.labels[1]
  expect(grouped?.type).toBe('M0921')
  expect(grouped?.leaders.map(leader => leader.from)).toEqual([[0.1, 0.2], [0.12, 0.21]])
  expect(grouped?.box.width).toBeGreaterThan(0)
})

it('marks rendered preview lines in the occupancy grid with the viewBox Y direction', () => {
  const view: readonly [number, number, number, number] = [0, -200000, 200000, 200000]
  const occupancy = buildCadCalloutOccupancy('<svg><line x1="100000" y1="100000" x2="180000" y2="100000" /></svg>', view)
  expect(occupancy.columns).toBe(360)
  expect(occupancy.cells[Math.round(0.5 * occupancy.rows) * occupancy.columns + Math.round(0.7 * occupancy.columns)]).toBe(1)
  expect(occupancy.cells[Math.round(0.2 * occupancy.rows) * occupancy.columns + Math.round(0.7 * occupancy.columns)]).toBe(0)
})

it('moves a label column away from dense preview geometry beside the door anchors', () => {
  const view: readonly [number, number, number, number] = [0, -200000, 200000, 200000]
  const lines = Array.from({ length: 80 }, (_, index) => {
    const y = 90000 + index * 500
    return `<line x1="100000" y1="${y}" x2="180000" y2="${y}" />`
  }).join('')
  const occupancy = buildCadCalloutOccupancy(`<svg>${lines}</svg>`, view)
  const layout = layoutCadCallouts([{ id: 'door', type: 'FM1034', anchors: [[0.5, 0.5]] }], view, occupancy)
  expect(layout.columns).toHaveLength(1)
  expect(layout.columns[0]?.side).not.toBe('right')
  expect(layout.columns[0]?.box.x).toBeLessThan(0.5)
})

it('keeps every inferred plan represented when no collision-free column fits', () => {
  const layout = layoutCadCallouts([{ id: 'door', type: 'A'.repeat(300), anchors: [[0.5, 0.5]] }], VIEW)
  expect(layout.columns).toHaveLength(1)
  expect(layout.columns[0]?.labels).toHaveLength(1)
  expect(layout.columns[0]?.labels[0]?.leaders).toHaveLength(1)
})
