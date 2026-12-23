/** Render image-only PDF pages with the bundled LibreOffice and OCR them on Windows. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConverter } from '@deepseek-ai/libreoffice-kit'
import { recognizeImageText } from './ocr.ts'

/**
 * OCR selected PDF pages after LibreOffice rasterizes them.
 * @param bytes - original PDF bytes.
 * @param pageIndexes - zero-based page indexes whose text layer was empty.
 * @returns recognized text keyed by zero-based page index; missing pages could not be OCRed.
 */
export async function ocrPdfPageImages(bytes: Uint8Array, pageIndexes: readonly number[]): Promise<Map<number, string>> {
  const texts = new Map<number, string>()
  if (process.platform !== 'win32' || pageIndexes.length === 0) return texts
  const base = mkdtempSync(join(tmpdir(), 'dsh-travel-pdf-ocr-'))
  const inputPath = join(base, 'input.pdf')
  const outputDir = join(base, 'pages')
  let converter: Awaited<ReturnType<typeof createConverter>> | null = null
  try {
    writeFileSync(inputPath, bytes)
    converter = await createConverter()
    const rendered = await converter.renderImages({
      inputPath, outputDir, pages: pageIndexes.map(index => index + 1), dpi: 120, maxPages: pageIndexes.length,
    })
    for (const image of rendered.images) {
      if (image.page === undefined) continue
      const text = await recognizeImageText(new Uint8Array(readFileSync(image.path)), `page-${image.page}.png`)
      if (text.trim() !== '') texts.set(image.page - 1, text)
    }
  } catch (_pdfOcrRenderUnavailable) {
    // Keep the original pages textless; the audit remains a manual-review result.
  } finally {
    if (converter !== null) {
      try { await converter.dispose() } catch (_pdfOcrDisposeFailed) { /* temporary converter teardown is best-effort */ }
    }
    rmSync(base, { recursive: true, force: true })
  }
  return texts
}
