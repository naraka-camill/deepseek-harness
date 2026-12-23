/** Optional host OCR for payment and invoice screenshots; unavailable platforms return empty text. */
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Windows.Media.Ocr is a Windows Runtime API; Windows PowerShell reaches it without an npm runtime.
const WINDOWS_OCR_SCRIPT = [
  '$ErrorActionPreference=\'Stop\'',
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  '[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null',
  '[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null',
  '[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null',
  '[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime] | Out-Null',
  '$generic=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq \'AsTask\' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 } | Select-Object -First 1',
  'function Await($op,$type){ $task=$generic.MakeGenericMethod($type).Invoke($null,@($op)); $task.Wait(); $task.Result }',
  '$file=Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:DSH_TRAVEL_OCR_PATH)) ([Windows.Storage.StorageFile])',
  '$stream=Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
  '$decoder=Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
  '$bitmap=Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
  '$engine=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new(\'zh-Hans-CN\'))',
  'if($null -eq $engine){ $engine=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new(\'en-US\')) }',
  'if($null -eq $engine){ exit 0 }',
  '$result=Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])',
  'Write-Output $result.Text',
].join('\n')

function plausibleImage(bytes: Uint8Array, extension: string): boolean {
  if (extension === '.png') {
    return bytes.byteLength > 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  }
  if (extension === '.jpg' || extension === '.jpeg') return bytes.byteLength > 3 && bytes[0] === 0xff && bytes[1] === 0xd8
  if (extension === '.webp') {
    return bytes.byteLength > 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
  }
  return false
}

function ocrDigits(value: string): string {
  return value.replace(/O/gu, '0').replace(/[IlL|]/gu, '1').replace(/&/gu, '8').replace(/S/gu, '5')
}

/** Normalize recognizer spacing, punctuation, and common misread digits for invoice parsing.
 * @param raw - text returned by the Windows OCR engine.
 * @returns text with numeric tokens repaired for invoice and claim extraction.
 */
export function normalizeRecognizedText(raw: string): string {
  const text = raw
    .replace(/[０-９]/gu, character => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
    .replace(/[．。·•]/gu, '.')
    .replace(/，/gu, ',')
    .replace(/([¥￥YyVv]?)\s*([0-9OIlL|&]{1,12})\s*\.\s*([0-9OIlL|&]{2})/gu, (match, prefix: string, whole: string, fraction: string) => {
      if (prefix === '' && !/[0-9]/.test(whole + fraction)) return match
      const symbol = prefix === '' ? '' : (/^[¥￥]$/u.test(prefix) ? prefix : '¥')
      return `${symbol}${ocrDigits(whole)}.${ocrDigits(fraction)}`
    })
  return text.replace(/([¥￥YyVv])\s+((?:[0-9OIlL|&]{1,3}\s+){1,4}?)([0-9OIlL|&]{2})(?![0-9OIlL|&])/gu,
    (match, prefix: string, whole: string, cents: string) => {
      const digits = whole.replace(/\s+/gu, '')
      if (!/[OIlL|&]/u.test(digits + cents)) return match
      return `${prefix === '¥' || prefix === '￥' ? prefix : '¥'}${ocrDigits(digits)}.${ocrDigits(cents)}`
    })
}

/**
 * Recognize text from one screenshot with the host Windows OCR engine.
 * @param bytes - original screenshot bytes.
 * @param fileName - original file name, used only to choose the temporary image suffix.
 * @returns whitespace-normalized OCR text, or an empty string when OCR is unavailable or fails.
 */
export async function recognizeImageText(bytes: Uint8Array, fileName: string): Promise<string> {
  if (process.platform !== 'win32') return ''
  const extension = extname(fileName).toLowerCase()
  if (!plausibleImage(bytes, extension)) return ''
  const directory = mkdtempSync(join(tmpdir(), 'dsh-travel-ocr-'))
  const path = join(directory, `image${extension}`)
  try {
    writeFileSync(path, bytes)
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_OCR_SCRIPT, 'utf16le').toString('base64'),
    ], {
      env: { ...process.env, DSH_TRAVEL_OCR_PATH: path }, windowsHide: true, timeout: 45_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
    })
    return normalizeRecognizedText(stdout.trim())
  } catch (_ocrUnavailableOrFailed) {
    return ''
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
