/** Small in-memory DXF drawing used by the workbench's sample action and parser tests. */

interface DemoInsert {
  readonly block: string
  readonly layer: string
  readonly x: number
  readonly y: number
  readonly rotation: number
}

const DEMO_INSERTS: readonly DemoInsert[] = [
  { block: 'M0921', layer: '门', x: 1200, y: 800, rotation: 0 },
  { block: 'M0921', layer: '门', x: 3600, y: 800, rotation: 0 },
  { block: 'M0921', layer: '门', x: 6000, y: 2400, rotation: 90 },
  { block: 'M1021', layer: '门', x: 1200, y: 3600, rotation: 0 },
  { block: 'M1021', layer: '门', x: 3600, y: 3600, rotation: 90 },
  { block: 'M1521', layer: '门', x: 7200, y: 3600, rotation: 0 },
  { block: 'FM1021', layer: '防火门', x: 7200, y: 1200, rotation: 0 },
  { block: 'W1215', layer: '门窗', x: 4800, y: 2400, rotation: 0 },
]

function insertLines(insert: DemoInsert): string[] {
  return [
    '0', 'INSERT', '8', insert.layer, '2', insert.block,
    '10', String(insert.x), '20', String(insert.y), '30', '0',
    '41', '1', '42', '1', '50', String(insert.rotation),
  ]
}

/** ASCII DXF sample with four door types, seven door instances and one non-door block. */
export const SAMPLE_DXF: string = [
  '0', 'SECTION', '2', 'HEADER',
  '9', '$ACADVER', '1', 'AC1032',
  '9', '$INSUNITS', '70', '4',
  '0', 'ENDSEC',
  '0', 'SECTION', '2', 'ENTITIES',
  ...DEMO_INSERTS.flatMap(insertLines),
  '0', 'ENDSEC', '0', 'EOF', '',
].join('\n')
