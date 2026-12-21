/** Host-side DWG reader: LibreDWG WebAssembly reads the drawing and emits a preview SVG. */
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import type { CadDoorReport } from '../client/cad/types.ts'
import { decodeCadText, parseDxfDoors } from '../client/cad/parser.ts'
import type { CadExtents } from './dxf-extents.ts'
import { readDxfExtents } from './dxf-extents.ts'
import { fitSvgToExtents, prepareSvgPreview } from './svg-text.ts'
import type { CadDwgReadFailureCode, CadDwgReadSuccess } from '../shared.ts'

type LibreDwgModule = typeof import('@mlightcad/libredwg-web')
type LibreDwgReader = Awaited<ReturnType<LibreDwgModule['LibreDwg']['create']>>

/** Internal DWG read result: the wire-safe preview plus the DXF text used for extraction and annotation. */
export interface CadDwgReadResult extends CadDwgReadSuccess {
  /** ASCII DXF exported by LibreDWG, or null when that optional export failed. */
  readonly dxfText: string | null
}

/** Failure carrying a wire code the browser can localize. */
export class CadDwgReadError extends Error {
  /** Machine-readable failure cause. */
  readonly code: CadDwgReadFailureCode
  /**
   * @param code - machine-readable failure cause.
   * @param message - developer-facing diagnostic.
   */
  constructor(code: CadDwgReadFailureCode, message: string) {
    super(message)
    this.name = 'CadDwgReadError'
    this.code = code
  }
}

/**
 * Reads DWG bytes through one lazily initialized LibreDWG WebAssembly instance.
 * Calls are serialized because the wasm filesystem and decoder hold shared state.
 */
export class CadDwgReader {
  private library: Promise<LibreDwgReader> | undefined
  private queue: Promise<void> = Promise.resolve()

  /**
   * Read one DWG drawing and produce its SVG preview, plus door rows when DXF export succeeds.
   * @param bytes - complete DWG source file.
   * @returns the preview and the optional door report.
   * @throws {CadDwgReadError} when the drawing cannot be decoded or rendered.
   */
  read(bytes: Uint8Array): Promise<CadDwgReadResult> {
    const result = this.queue.then(() => this.readSequential(bytes))
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  private getLibrary(): Promise<LibreDwgReader> {
    if (this.library === undefined) {
      this.library = (async () => {
        const { LibreDwg } = await import('@mlightcad/libredwg-web')
        return await LibreDwg.create(wasmDirectory())
      })().catch((error: unknown) => {
        this.library = undefined
        throw error
      })
    }
    return this.library
  }

  private async readSequential(bytes: Uint8Array): Promise<CadDwgReadResult> {
    const lib = await this.getLibrary()
    const { Dwg_File_Type } = await import('@mlightcad/libredwg-web')
    const buffer = new ArrayBuffer(bytes.byteLength)
    new Uint8Array(buffer).set(bytes)

    let pointer: number | undefined
    try {
      pointer = lib.dwg_read_data(buffer, Dwg_File_Type.DWG)
    } catch (error) {
      throw new CadDwgReadError('dwg-unreadable', errorMessage(error))
    }
    if (pointer === undefined || pointer === 0) {
      throw new CadDwgReadError('dwg-unreadable', 'LibreDWG could not decode the DWG file')
    }

    let database: ReturnType<LibreDwgReader['convert']>
    try {
      database = lib.convert(pointer)
    } catch (error) {
      lib.dwg_free(pointer)
      throw new CadDwgReadError('dwg-unreadable', errorMessage(error))
    }
    lib.dwg_free(pointer)

    let svg: string
    try {
      svg = prepareSvgPreview(lib.dwg_to_svg(database))
    } catch (error) {
      throw new CadDwgReadError('dwg-unreadable', errorMessage(error))
    }
    if (svg.trim() === '') {
      throw new CadDwgReadError('dwg-unreadable', 'The drawing produced no SVG preview')
    }

    let report: CadDoorReport | null = null
    let extents: CadExtents | null = null
    let dxfText: string | null = null
    try {
      const dxf = readDxfSource(lib, buffer)
      if (dxf !== null) {
        report = dxf.report
        extents = dxf.extents
        dxfText = dxf.text
      }
    } catch (_dxfError) {
      // The preview stays useful when the optional DXF export cannot produce a door report.
      report = null
    }
    if (extents !== null) svg = fitSvgToExtents(svg, extents)
    return { ok: true, report, svg, dxfText }
  }
}

function readDxfSource(
  lib: LibreDwgReader,
  buffer: ArrayBuffer,
): { report: CadDoorReport; extents: CadExtents | null; text: string } | null {
  const dxf = lib.dwg_write_dxf(buffer)
  if (dxf === null) return null
  const text = decodeCadText(dxf)
  return { report: parseDxfDoors(text), extents: readDxfExtents(text), text }
}

function wasmDirectory(): string {
  const require = createRequire(import.meta.url)
  const entry = require.resolve('@mlightcad/libredwg-web')
  return join(dirname(entry), '..', 'wasm') + sep
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
