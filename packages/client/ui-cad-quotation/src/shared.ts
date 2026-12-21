/** Wire contract shared by the browser workbench and the host DWG reader route. */
import type { CadDoorReport } from './client/cad/types.ts'

/** Root-relative pathname that accepts raw DWG bytes over POST. */
export const CAD_DWG_READ_PATH = '/api/cad-quotation/dwg'

/** Root-relative prefix of the quotation case, review, and quote API. */
export const CAD_API_PREFIX = '/api/cad-quotation'

/** Largest DWG source file accepted by both the page and the host route. */
export const CAD_MAX_FILE_BYTES = 50 * 1024 * 1024

/** Machine-readable failures returned to the workbench. */
export type CadDwgReadFailureCode = 'forbidden' | 'method-not-allowed' | 'too-large' | 'bad-request' | 'dwg-unreadable' | 'internal-error'

/** Successful DWG read: the door report (when extraction was possible) and the SVG preview. */
export interface CadDwgReadSuccess {
  readonly ok: true
  /** Aggregated door report, or null when LibreDWG read the drawing but could not export its DXF. */
  readonly report: CadDoorReport | null
  /** The complete SVG preview produced from the model-space drawing. */
  readonly svg: string
}

/** HTTP failure body; the client localizes its code. */
export interface CadDwgReadFailure {
  readonly ok: false
  readonly code: CadDwgReadFailureCode
}

/** Every JSON response body the DWG read route returns. */
export type CadDwgReadResponse = CadDwgReadSuccess | CadDwgReadFailure
