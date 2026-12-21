// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { fitSvgToExtents, prepareSvgPreview, repairSvgText } from '../src/host/svg-text.ts'

describe('repairSvgText', () => {
  it('escapes drawing text that would otherwise make the SVG invalid XML', () => {
    const raw = '<svg><text x="1" y="2">8.0<27.5 &amp;</text><text>next</text><line x1="1" /></svg>'
    expect(repairSvgText(raw)).toBe('<svg><text x="1" y="2">8.0&lt;27.5 &amp;amp;</text><text>next</text><line x1="1" /></svg>')
  })

  it('drops XML-invalid control characters without touching structural markup', () => {
    const raw = '<svg><text>a\u0000b</text><line x1="1" /></svg>'
    expect(repairSvgText(raw)).toBe('<svg><text>ab</text><line x1="1" /></svg>')
  })

  it('stops inherited text strokes while keeping the drawing markup', () => {
    expect(prepareSvgPreview('<svg viewBox="0 0 10 10"><text>note</text></svg>'))
      .toBe('<svg viewBox="0 0 10 10"><style>text{stroke:none}svg *{vector-effect:non-scaling-stroke}svg g{stroke-width:1px}</style><text>note</text></svg>')
  })

  it('fits a mostly-empty viewBox to the drawing extents', () => {
    const svg = '<svg viewBox="-1000 -1000 2000 2000"><g /></svg>'
    expect(fitSvgToExtents(svg, { minX: 0, minY: 0, maxX: 100, maxY: 100 }))
      .toBe('<svg viewBox="-3 -103 106 106"><g /></svg>')
    expect(fitSvgToExtents('<svg viewBox="0 0 100 100"></svg>', { minX: 0, minY: 0, maxX: 100, maxY: 100 }))
      .toBe('<svg viewBox="0 0 100 100"></svg>')
  })
})
