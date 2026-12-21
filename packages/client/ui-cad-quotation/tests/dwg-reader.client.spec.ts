// @vitest-environment node
/** The host reader decodes a real DWG into an SVG preview and reports unreadable bytes safely. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CadDwgReader, CadDwgReadError } from '../src/host/dwg-reader.ts'

const SAMPLE = new Uint8Array(readFileSync(fileURLToPath(new URL('./fixtures/example_2013.dwg', import.meta.url))))

describe('CadDwgReader', () => {
  it('reads a real DWG drawing into an SVG preview and door report', async () => {
    const reader = new CadDwgReader()
    const result = await reader.read(SAMPLE)
    expect(result.ok).toBe(true)
    expect(result.svg).toContain('<svg')
    expect(result.svg).toContain('viewBox=')
    expect(result.report).not.toBeNull()
    expect(result.report?.insertCount).toBeGreaterThan(0)
    expect(result.dxfText).toContain('SECTION')
  }, 120000)

  it('turns unreadable bytes into a wire-safe failure', async () => {
    const reader = new CadDwgReader()
    let caught: unknown
    try {
      await reader.read(new TextEncoder().encode('not-a-dwg'))
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CadDwgReadError)
    expect((caught as CadDwgReadError).code).toBe('dwg-unreadable')
  })
})
