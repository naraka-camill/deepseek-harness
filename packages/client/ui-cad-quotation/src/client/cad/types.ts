/** Door data read from a CAD drawing's model space. */

/** Drawing units the parser can label from the DXF header. */
export type CadDrawingUnit = 'mm' | 'cm' | 'm' | 'in' | 'ft' | 'unitless' | 'unknown'

/** One door type aggregated across its model-space door blocks or door labels. */
export interface CadDoorRow {
  /** Block name used by the drawing, for example M0921. */
  readonly type: string
  /** Nominal opening width in millimetres, when the block name or ATTRIB values state it. */
  readonly widthMm: number | null
  /** Nominal opening height in millimetres, when the block name or ATTRIB values state it. */
  readonly heightMm: number | null
  /** Number of model-space INSERT entities for this type and size. */
  readonly count: number
  /** Layers that carry at least one of those instances. */
  readonly layers: readonly string[]
  /** Input that supplied the size: block name, ATTRIB values, a visible door label, or neither. */
  readonly sizeSource: 'block-name' | 'attributes' | 'label' | 'none'
}

/** One model-space door marker and its point in drawing units. */
export interface CadDoorInstance {
  /** Block name or visible door label used by the drawing. */
  readonly type: string
  /** Nominal opening width in millimetres, when a block, ATTRIB value, or door label states it. */
  readonly widthMm: number | null
  /** Nominal opening height in millimetres, when a block, ATTRIB value, or door label states it. */
  readonly heightMm: number | null
  /** Layer of this INSERT or label. */
  readonly layer: string
  /** DXF insertion or label point X, or null when the entity omits it. */
  readonly x: number | null
  /** DXF insertion or label point Y, or null when the entity omits it. */
  readonly y: number | null
}

/** Result of reading door blocks or visible door labels from a DXF drawing. */
export interface CadDoorReport {
  /** $ACADVER value, when the header declares one. */
  readonly dxfVersion: string | null
  /** $INSUNITS value expressed as a unit label. */
  readonly unit: CadDrawingUnit
  /** Aggregated door types in first-appearance order. */
  readonly rows: readonly CadDoorRow[]
  /** Every door block or label in model-space order, used to place drawing markers. */
  readonly instances: readonly CadDoorInstance[]
  /** Total number of extracted door instances. */
  readonly totalDoors: number
  /** Total number of model-space INSERT entities, door or not. */
  readonly insertCount: number
  /** Number of door rows without either a width or a height. */
  readonly unknownSizeTypes: number
}

/** Stable failure causes the workbench turns into localized messages. */
export type CadParseErrorCode = 'empty-file' | 'dwg-unsupported' | 'binary-dxf-unsupported' | 'not-dxf' | 'invalid-dxf'
