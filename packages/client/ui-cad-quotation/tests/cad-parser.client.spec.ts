// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { CadParseError, parseCadBytes, parseDxfDoors } from '../src/client/cad/parser.ts'
import { SAMPLE_DXF } from '../src/client/cad/demo.ts'

function dxf(entities: string[], insunits = 4, extents?: readonly [number, number, number, number]): string {
  return [
    '0', 'SECTION', '2', 'HEADER',
    '9', '$ACADVER', '1', 'AC1027',
    '9', '$INSUNITS', '70', String(insunits),
    ...(extents === undefined ? [] : [
      '9', '$EXTMIN', '10', String(extents[0]), '20', String(extents[1]),
      '9', '$EXTMAX', '10', String(extents[2]), '20', String(extents[3]),
    ]),
    '0', 'ENDSEC',
    '0', 'SECTION', '2', 'ENTITIES',
    ...entities,
    '0', 'ENDSEC', '0', 'EOF', '',
  ].join('\n')
}

function insert(block: string, extra: string[] = []): string[] {
  return ['0', 'INSERT', '8', '门', '2', block, '10', '100', '20', '200', ...extra]
}

function attrib(tag: string, value: string): string[] {
  return ['0', 'ATTRIB', '2', tag, '1', value]
}

function text(value: string, x: number, y: number, layer = 'WINDOW_TEXT'): string[] {
  return ['0', 'TEXT', '8', layer, '1', value, '10', String(x), '20', String(y), '40', '300']
}

describe('parseDxfDoors', () => {
  it('aggregates the sample drawing into four door types and seven doors', () => {
    const report = parseDxfDoors(SAMPLE_DXF)
    expect(report.dxfVersion).toBe('AC1032')
    expect(report.unit).toBe('mm')
    expect(report.totalDoors).toBe(7)
    expect(report.insertCount).toBe(8)
    expect(report.unknownSizeTypes).toBe(0)
    expect(report.rows).toEqual([
      { type: 'M0921', widthMm: 900, heightMm: 2100, count: 3, layers: ['门'], sizeSource: 'block-name' },
      { type: 'M1021', widthMm: 1000, heightMm: 2100, count: 2, layers: ['门'], sizeSource: 'block-name' },
      { type: 'M1521', widthMm: 1500, heightMm: 2100, count: 1, layers: ['门'], sizeSource: 'block-name' },
      { type: 'FM1021', widthMm: 1000, heightMm: 2100, count: 1, layers: ['防火门'], sizeSource: 'block-name' },
    ])
  })

  it('prefers ATTRIB width and height values and converts metres to millimetres', () => {
    const report = parseDxfDoors(dxf([
      ...insert('door-special', ['66', '1']),
      ...attrib('宽度', '0.9m'), ...attrib('高度', '2100mm'), '0', 'SEQEND',
    ]))
    expect(report.rows).toEqual([
      { type: 'door-special', widthMm: 900, heightMm: 2100, count: 1, layers: ['门'], sizeSource: 'attributes' },
    ])
  })

  it('fills a missing attribute dimension from the door code', () => {
    const report = parseDxfDoors(dxf([
      ...insert('M1021', ['66', '1']), ...attrib('H', '2200'), '0', 'SEQEND',
    ]))
    expect(report.rows[0]).toMatchObject({ type: 'M1021', widthMm: 1000, heightMm: 2200, sizeSource: 'attributes' })
  })

  it('converts bare attribute sizes using the declared drawing units and ignores paper-space inserts', () => {
    const inches = parseDxfDoors(dxf([
      ...insert('door-inch', ['66', '1']), ...attrib('WIDTH', '36'), ...attrib('HEIGHT', '84'), '0', 'SEQEND',
    ], 1))
    expect(inches.rows[0]).toMatchObject({ widthMm: 914, heightMm: 2134, sizeSource: 'attributes' })
    const paper = parseDxfDoors(dxf([...insert('M0921', ['67', '1'])]))
    expect(paper.totalDoors).toBe(0)
    expect(paper.insertCount).toBe(0)
  })

  it('ignores non-door blocks and reports doors without a readable size', () => {
    const report = parseDxfDoors(dxf([
      ...insert('W1215'),
      ...insert('DYNAMIC-WIDGET'),
      ...insert('门-异形'),
    ]))
    expect(report.insertCount).toBe(3)
    expect(report.totalDoors).toBe(1)
    expect(report.unknownSizeTypes).toBe(1)
    expect(report.rows[0]).toMatchObject({ type: '门-异形', widthMm: null, heightMm: null, sizeSource: 'none' })
  })

  it('reads a three or four digit width and accepts the explicit size notation', () => {
    const report = parseDxfDoors(dxf([
      ...insert('M900'),
      ...insert('M-1000x2100'),
      ...insert('M-900*2200'),
    ]))
    expect(report.rows).toEqual([
      { type: 'M900', widthMm: 900, heightMm: null, count: 1, layers: ['门'], sizeSource: 'block-name' },
      { type: 'M-1000x2100', widthMm: 1000, heightMm: 2100, count: 1, layers: ['门'], sizeSource: 'block-name' },
      { type: 'M-900*2200', widthMm: 900, heightMm: 2200, count: 1, layers: ['门'], sizeSource: 'block-name' },
    ])
  })

  it('reads visible door labels, derives their sizes, and ignores overlapping duplicates and schedule text', () => {
    const report = parseDxfDoors(dxf([
      ...insert('UNLABELLED-DOOR'),
      ...text('FM1034', 2000, 2000),
      ...text('FM1034', 2000, 2000, 'Defpoints'),
      ...text('FM1523乙', 4000, 2000),
      ...text('FM乙1023', 5000, 2000),
      ...text('MLC3943', 6000, 2000),
      ...text('M0923', 3000, 2000),
      ...text('M1023A', 3000, 2500),
      ...text('C2024', 2500, 2000),
      ...text('MQ4942', 2500, 2200),
      ...text('FM1034', 500, 500),
    ], 4, [1000, 1000, 7000, 3000]))
    expect(report.rows).toEqual([
      { type: 'FM1034', widthMm: 1000, heightMm: 3400, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' },
      { type: 'FM1523乙', widthMm: 1500, heightMm: 2300, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' },
      { type: 'FM乙1023', widthMm: 1000, heightMm: 2300, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' },
      { type: 'MLC3943', widthMm: 3900, heightMm: 4300, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' },
      { type: 'M0923', widthMm: 900, heightMm: 2300, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' },
      { type: 'M1023A', widthMm: 1000, heightMm: 2300, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' },
    ])
    expect(report.instances).toHaveLength(6)
    expect(report.totalDoors).toBe(6)
    expect(report.unknownSizeTypes).toBe(0)
    expect(report.insertCount).toBe(1)
  })

  it('reads door labels when the DXF header has no extents', () => {
    const report = parseDxfDoors(dxf([...text('FM1034', 2000, 2000)]))
    expect(report.rows).toEqual([
      { type: 'FM1034', widthMm: 1000, heightMm: 3400, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' },
    ])
  })
  it('reads plain MTEXT door labels', () => {
    const report = parseDxfDoors(dxf([
      '0', 'MTEXT', '8', 'WINDOW_TEXT', '1', 'FM1034', '10', '2000', '20', '2000', '40', '300',
    ]))
    expect(report.rows).toEqual([
      { type: 'FM1034', widthMm: 1000, heightMm: 3400, count: 1, layers: ['WINDOW_TEXT'], sizeSource: 'label' },
    ])
  })
  it('rejects label-like window text and MQ codes', () => {
    expect(parseDxfDoors(dxf([
      ...text('C2024', 2000, 2000),
      ...text('MQ4942', 2100, 2000),
      ...text('MQ13242', 2200, 2000),
    ])).totalDoors).toBe(0)
  })
})

function codeOf(run: () => unknown): string | undefined {
  try {
    run()
    return undefined
  } catch (error) {
    return error instanceof CadParseError ? error.code : 'other'
  }
}

describe('parseCadBytes', () => {
  it('reports stable causes for unsupported and invalid files', () => {
    expect(codeOf(() => parseCadBytes(new Uint8Array()))).toBe('empty-file')
    expect(codeOf(() => parseCadBytes(new TextEncoder().encode('AC1027 binary')))).toBe('dwg-unsupported')
    expect(codeOf(() => parseCadBytes(new TextEncoder().encode('AutoCAD Binary DXF\r\n')))).toBe('binary-dxf-unsupported')
    expect(codeOf(() => parseCadBytes(new TextEncoder().encode('plain text without groups')))).toBe('not-dxf')
    expect(codeOf(() => parseCadBytes(new TextEncoder().encode('not-a-code\nvalue')))).toBe('invalid-dxf')
  })

  it('falls back to GB18030 for a Chinese-encoded door block name', () => {
    const encoder = new TextEncoder()
    const parts = [
      encoder.encode('0\nSECTION\n2\nENTITIES\n0\nINSERT\n8\n'),
      new Uint8Array([0xc3, 0xc5]),
      encoder.encode('\n2\n'),
      new Uint8Array([0xc3, 0xc5]),
      encoder.encode('A\n0\nENDSEC\n0\nEOF\n'),
    ]
    const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
    let offset = 0
    for (const part of parts) { bytes.set(part, offset); offset += part.length }
    const report = parseCadBytes(bytes)
    expect(report.rows[0]).toMatchObject({ type: '门A', count: 1 })
  })
})
