/** Locate the case file named by a finding evidence label and format its workspace location. */
import type { TravelFileRecord } from './domain.ts'

/**
 * Keep enough of an absolute workspace path to identify the original without repeating the user's full workspace root.
 * @param path - absolute workspace file path.
 * @returns path beginning at the audit workspace folder when present.
 */
export function workspacePathLabel(path: string): string {
  const index = path.search(/差旅报销审核[\\/]/u)
  return index >= 0 ? path.slice(index) : path
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, '/')
}

/**
 * Match evidence such as `claim.xlsx! D54`, `file.pdf: 123.00`, or a relative file path.
 * @param evidence - finding evidence label produced by the audit engine.
 * @param files - files belonging to the case.
 * @returns the matching file record, or null for non-file evidence such as a standards row.
 */
export function evidenceFile(evidence: string, files: readonly TravelFileRecord[]): TravelFileRecord | null {
  const raw = evidence.trim()
  if (raw === '' || raw.startsWith('…') || raw.startsWith('...')) return null
  const bang = raw.indexOf('!')
  const head = normalizePath(bang >= 0 ? raw.slice(0, bang) : raw)
  for (const file of files) {
    const names = [normalizePath(file.name), normalizePath(file.relativePath)]
    if (names.includes(head)) return file
  }
  for (const file of files) {
    const names = [normalizePath(file.name), normalizePath(file.relativePath)]
    for (const name of names) {
      if (name !== '' && (raw === name || raw.startsWith(`${name}! `) || raw.startsWith(`${name}: `))) return file
    }
  }
  return null
}
