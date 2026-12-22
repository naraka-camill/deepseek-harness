/** Finding evidence with links to the actual workspace original file. */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TravelFileRecord } from '../../domain.ts'
import { evidenceFile, workspacePathLabel } from '../../evidence.ts'
import { openTravelWorkspaceFile, travelWorkspaceFileUrl } from '../travel-api.ts'
import css from './TravelWorkbenchPage.module.css'

/** Props of the shared evidence link list. */
export interface EvidenceLinksProps {
  readonly evidence: readonly string[]
  readonly files: readonly TravelFileRecord[]
  readonly caseId: string
  readonly t: PropsLocale<'travelAudit'>['t']
  /** Keep the raw cell or file evidence label above the link. */
  readonly showLabel?: boolean
  /** Limit linked originals in compact previews while preserving all labels in audit details. */
  readonly maxLinks?: number
}

function originalLink(caseId: string, file: TravelFileRecord, t: EvidenceLinksProps['t']): ReactNode {
  return (
    <div className={css.evidenceLinkRow}>
      <a className={css.textLink} href={travelWorkspaceFileUrl(caseId, file.id)} target="_blank" rel="noreferrer"
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          void openTravelWorkspaceFile(caseId, file.id).catch(() => {
            window.open(travelWorkspaceFileUrl(caseId, file.id), '_blank', 'noopener,noreferrer')
          })
        }}>
        {t('audit.openOriginal')}
      </a>
      <code className={css.evidencePath} title={file.workspacePath ?? undefined}>{workspacePathLabel(file.workspacePath ?? '')}</code>
    </div>
  )
}

/**
 * Render evidence labels and, when mirrored, the actual workspace path with an open link.
 * @param props - evidence labels, case files, case id, translator, label visibility, and link limit.
 * @returns the evidence list.
 */
export function EvidenceLinks({ evidence, files, caseId, t, showLabel = true, maxLinks }: EvidenceLinksProps): ReactNode {
  const linked = [...new Map(evidence
    .map(item => evidenceFile(item, files))
    .filter((file): file is TravelFileRecord => file !== null && Boolean(file.workspacePath))
    .map(file => [file.id, file])).values()]
  if (!showLabel) {
    if (linked.length === 0) return null
    const shown = maxLinks === undefined ? linked : linked.slice(0, maxLinks)
    return (
      <ul className={css.evidenceList}>
        {shown.map(file => <li key={file.id} className={css.evidenceItem}>{originalLink(caseId, file, t)}</li>)}
        {linked.length > shown.length && <li className={css.meta}>{t('audit.moreOriginals', { count: linked.length - shown.length })}</li>}
      </ul>
    )
  }
  return (
    <ul className={css.evidenceList}>
      {evidence.map((item, index) => {
        const file = evidenceFile(item, files)
        return (
          <li key={`${item}:${index}`} className={css.evidenceItem}>
            <code>{item}</code>
            {file?.workspacePath !== undefined && file.workspacePath !== null && originalLink(caseId, file, t)}
          </li>
        )
      })}
    </ul>
  )
}
