/** Reviewer-editable audit inputs prefilled from parsed facts, with manual overrides saved separately. */
import { useEffect, useState, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  amountText, type TravelCaseDetail, type TravelClaimAmounts, type TravelManualFacts,
} from '../../domain.ts'
import type { TravelLocaleKey } from '../locales.ts'
import css from './TravelWorkbenchPage.module.css'

interface FactsDraft {
  applicant: string
  department: string
  travelStart: string
  travelEnd: string
  claimedTotal: string
  nights: string
  claimKm: string
  approvalKm: string
  approvalTotal: string
  amounts: Record<keyof TravelClaimAmounts, string>
}

const amountFields: readonly { key: keyof TravelClaimAmounts; label: TravelLocaleKey }[] = [
  { key: 'oilSubsidy', label: 'facts.oilSubsidy' },
  { key: 'carAllowance', label: 'facts.carAllowance' },
  { key: 'accommodation', label: 'facts.accommodation' },
  { key: 'toll', label: 'facts.toll' },
  { key: 'meal', label: 'facts.meal' },
  { key: 'transportSubsidy', label: 'facts.transportSubsidy' },
  { key: 'transportTickets', label: 'facts.transportTickets' },
  { key: 'parking', label: 'facts.parking' },
  { key: 'other', label: 'facts.other' },
]

function nullableText(value: number | null): string {
  return value === null ? '' : String(value)
}

function draftOf(detail: TravelCaseDetail): FactsDraft {
  const facts = detail.facts
  return {
    applicant: facts.applicant,
    department: facts.department,
    travelStart: facts.travelStart,
    travelEnd: facts.travelEnd,
    claimedTotal: nullableText(facts.claimedTotal),
    nights: nullableText(facts.nights),
    claimKm: nullableText(facts.claimKm),
    approvalKm: nullableText(facts.approvalKm),
    approvalTotal: nullableText(facts.approvalTotal),
    amounts: {
      oilSubsidy: nullableText(facts.amounts.oilSubsidy),
      carAllowance: nullableText(facts.amounts.carAllowance),
      accommodation: nullableText(facts.amounts.accommodation),
      toll: nullableText(facts.amounts.toll),
      meal: nullableText(facts.amounts.meal),
      transportSubsidy: nullableText(facts.amounts.transportSubsidy),
      transportTickets: nullableText(facts.amounts.transportTickets),
      parking: nullableText(facts.amounts.parking),
      other: nullableText(facts.amounts.other),
    },
  }
}

function nullableNumber(text: string): number | null | 'invalid' {
  const normalized = text.trim().replace(/[,\s，]/gu, '')
  if (normalized === '') return null
  if (!/^\d+(?:\.\d+)?$/u.test(normalized)) return 'invalid'
  const value = Number(normalized)
  return Number.isFinite(value) && value >= 0 ? value : 'invalid'
}

function nullableInteger(text: string): number | null | 'invalid' {
  const value = nullableNumber(text)
  if (value === 'invalid' || value === null) return value
  return Number.isInteger(value) ? value : 'invalid'
}

function hasManualOverrides(detail: TravelCaseDetail): boolean {
  return Object.keys(detail.case.manual).some(key => key !== 'amounts')
    || (detail.case.manual.amounts !== undefined && Object.keys(detail.case.manual.amounts).length > 0)
}

function standardValue(numeric: number | null, raw: string): string {
  return numeric !== null ? amountText(numeric) : raw.trim() === '' ? '—' : raw.trim()
}

/** Props of the reviewable audit input form. */
export interface FactsFormProps {
  readonly detail: TravelCaseDetail
  readonly busy: boolean
  readonly t: PropsLocale<'travelAudit'>['t']
  readonly onSave: (manual: TravelManualFacts) => Promise<void>
  readonly onReset: () => Promise<void>
}

/**
 * Render prefilled effective facts and let a reviewer save a full manual override or restore parsed facts.
 * @param props - current case detail, semantic busy flag, translator, and save/reset actions.
 * @returns the audit input card.
 */
export function FactsForm({ detail, busy, t, onSave, onReset }: FactsFormProps): ReactNode {
  const [draft, setDraft] = useState<FactsDraft>(() => draftOf(detail))
  const [localError, setLocalError] = useState<string | null>(null)

  useEffect(() => {
    setDraft(draftOf(detail))
    setLocalError(null)
  }, [detail.case.id, detail.case.updatedAt])

  const setText = (field: Exclude<keyof FactsDraft, 'amounts'>, value: string): void => {
    setDraft(previous => ({ ...previous, [field]: value }))
  }
  const setAmount = (key: keyof TravelClaimAmounts, value: string): void => {
    setDraft(previous => ({ ...previous, amounts: { ...previous.amounts, [key]: value } }))
  }

  const save = async (): Promise<void> => {
    const claimedTotal = nullableNumber(draft.claimedTotal)
    const nights = nullableInteger(draft.nights)
    const claimKm = nullableNumber(draft.claimKm)
    const approvalKm = nullableNumber(draft.approvalKm)
    const approvalTotal = nullableNumber(draft.approvalTotal)
    const amounts: Partial<TravelClaimAmounts> = {}
    let invalid = false
    for (const key of Object.keys(draft.amounts) as Array<keyof TravelClaimAmounts>) {
      const value = nullableNumber(draft.amounts[key])
      if (value === 'invalid') invalid = true
      else amounts[key] = value
    }
    if (invalid || [claimedTotal, nights, claimKm, approvalKm, approvalTotal].includes('invalid')) {
      setLocalError(t('error.invalidNumber'))
      return
    }
    if (claimedTotal === 'invalid' || nights === 'invalid' || claimKm === 'invalid' || approvalKm === 'invalid'
      || approvalTotal === 'invalid') return
    setLocalError(null)
    try {
      await onSave({
        applicant: draft.applicant.trim(), department: draft.department.trim(),
        travelStart: draft.travelStart, travelEnd: draft.travelEnd,
        claimedTotal, nights, claimKm, approvalKm, approvalTotal, amounts,
      })
    } catch {
      // The page renders the actionable host failure above the workbench.
    }
  }

  const reset = async (): Promise<void> => {
    try { await onReset() } catch {
      // The page renders the actionable host failure above the workbench.
    }
  }

  const claim = detail.case.claim
  const autoSummary = claim === null
    ? t('facts.noClaimSummary')
    : t('facts.autoSummary', {
      period: `${claim.periodStart || '—'} ~ ${claim.periodEnd || '—'}`, total: amountText(claim.total),
    })
  const standardSummary = detail.standardRow !== null
    ? t('facts.standardMatched', {
      row: String(detail.standardRow.sourceRow), name: detail.standardRow.name, department: detail.standardRow.department || '—',
      accommodation: standardValue(detail.standardRow.accommodation, detail.standardRow.accommodationRaw),
      transport: standardValue(detail.standardRow.transport, detail.standardRow.transportRaw),
      meal: standardValue(detail.standardRow.meal, detail.standardRow.mealRaw),
      resident: detail.standardRow.resident || '—',
    })
    : null

  return (
    <section className={css.card} aria-label={t('facts.title')}>
      <div className={css.cardHead}>
        <div>
          <h2 className={css.sectionTitle}>{t('facts.title')}</h2>
          <p className={css.meta}>{t('facts.description')}</p>
        </div>
        {hasManualOverrides(detail) && <span className={css.badge}>{t('facts.overrideActive')}</span>}
      </div>
      <p className={css.note}>{autoSummary}</p>
      {detail.standardRow !== null && standardSummary !== null && <p className={css.successNote}>{standardSummary}</p>}
      {detail.standardRow === null && <p className={css.warn}>{t('facts.standardUnmatched')}</p>}
      <div className={css.formGrid}>
        <label className={css.field}><span>{t('facts.applicant')}</span>
          <input value={draft.applicant} disabled={busy} onChange={(event) => { setText('applicant', event.target.value) }} />
        </label>
        <label className={css.field}><span>{t('facts.department')}</span>
          <input value={draft.department} disabled={busy} onChange={(event) => { setText('department', event.target.value) }} />
        </label>
        <label className={css.field}><span>{t('facts.travelStart')}</span>
          <input type="date" value={draft.travelStart} disabled={busy} onChange={(event) => { setText('travelStart', event.target.value) }} />
        </label>
        <label className={css.field}><span>{t('facts.travelEnd')}</span>
          <input type="date" value={draft.travelEnd} disabled={busy} onChange={(event) => { setText('travelEnd', event.target.value) }} />
        </label>
      </div>
      <div className={css.formGrid}>
        <label className={css.field}><span>{t('facts.claimedTotal')}</span>
          <input inputMode="decimal" value={draft.claimedTotal} placeholder="—" disabled={busy}
            onChange={(event) => { setText('claimedTotal', event.target.value) }} />
        </label>
        <label className={css.field}><span>{t('facts.nights')}</span>
          <input inputMode="numeric" value={draft.nights} placeholder="—" disabled={busy}
            onChange={(event) => { setText('nights', event.target.value) }} />
        </label>
        <label className={css.field}><span>{t('facts.claimKm')}</span>
          <input inputMode="decimal" value={draft.claimKm} placeholder="—" disabled={busy}
            onChange={(event) => { setText('claimKm', event.target.value) }} />
        </label>
        <label className={css.field}><span>{t('facts.approvalKm')}</span>
          <input inputMode="decimal" value={draft.approvalKm} placeholder="—" title={t('facts.optionalHint')} disabled={busy}
            onChange={(event) => { setText('approvalKm', event.target.value) }} />
        </label>
        <label className={css.field}><span>{t('facts.approvalTotal')}</span>
          <input inputMode="decimal" value={draft.approvalTotal} placeholder="—" title={t('facts.optionalHint')} disabled={busy}
            onChange={(event) => { setText('approvalTotal', event.target.value) }} />
        </label>
      </div>
      <h3 className={css.subTitle}>{t('facts.amountsTitle')}</h3>
      <div className={css.amountGrid}>
        {amountFields.map(field => (
          <label key={field.key} className={css.field}><span>{t(field.label)}</span>
            <input inputMode="decimal" value={draft.amounts[field.key]} placeholder="—" disabled={busy}
              onChange={(event) => { setAmount(field.key, event.target.value) }} />
          </label>
        ))}
      </div>
      {localError !== null && <p className={css.fieldError} role="alert">{localError}</p>}
      <div className={css.actionRow}>
        <button type="button" className={css.actionButtonPrimary} onClick={() => { void save() }} disabled={busy}>
          {busy ? t('facts.saving') : t('facts.save')}
        </button>
        <button type="button" className={css.actionButton} onClick={() => { void reset() }} disabled={busy || !hasManualOverrides(detail)}>
          {t('facts.reset')}
        </button>
      </div>
    </section>
  )
}
