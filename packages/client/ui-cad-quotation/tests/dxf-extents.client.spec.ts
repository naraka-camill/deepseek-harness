// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { readDxfExtents } from '../src/host/dxf-extents.ts'

describe('readDxfExtents', () => {
  it('reads the header drawing extents', () => {
    const text = ['9', '$EXTMIN', '10', '1', '20', '2', '9', '$EXTMAX', '10', '11', '20', '22'].join('\n')
    expect(readDxfExtents(text)).toEqual({ minX: 1, minY: 2, maxX: 11, maxY: 22 })
  })

  it('returns null for missing or degenerate extents', () => {
    expect(readDxfExtents('')).toBeNull()
    expect(readDxfExtents(['9', '$EXTMIN', '10', '1', '20', '2'].join('\n'))).toBeNull()
    expect(readDxfExtents(['9', '$EXTMIN', '10', '1', '20', '2', '9', '$EXTMAX', '10', '1', '20', '2'].join('\n'))).toBeNull()
  })
})
