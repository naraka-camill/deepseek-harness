/** Deterministic travel-expense audit rules, immutable digests, and summary calculation. */
import { createHash } from 'node:crypto'
import {
  TRAVEL_AUDIT_RULES, TRAVEL_AUDIT_WORKFLOW, findStandardRow, inclusiveDayCount, resolveTravelFacts, standardFlags,
  type TravelAuditCase, type TravelAuditRun, type TravelAuditStep, type TravelClaimAmounts, type TravelConclusion,
  type TravelFileRecord, type TravelFinding, type TravelFindingCode, type TravelFindingStatus,
  type TravelInvoiceRecord, type TravelInvoiceSummary, type TravelStandardSnapshot,
} from '../domain.ts'

/**
 * Sorted-key JSON encoding used by all audit digests.
 * @param value - JSON value to encode.
 * @returns canonical JSON text.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson only accepts finite numbers')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item)).join(',') + ']'
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort()
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}'
  }
  throw new TypeError('canonicalJson only accepts JSON values')
}

/**
 * Compute SHA-256 over canonical JSON.
 * @param value - JSON value to digest.
 * @returns lowercase hexadecimal digest.
 */
export function digestJson(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function money(value: number | null): string {
  return value === null ? '—' : value.toFixed(2)
}

function absDiff(left: number, right: number): number {
  return round2(Math.abs(left - right))
}

function sorted<T>(values: readonly T[], key: (value: T) => string): T[] {
  return [...values].sort((left, right) => {
    const a = key(left)
    const b = key(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
}

interface DuplicateInvoiceGroup {
  readonly invoiceNo: string
  readonly records: readonly TravelInvoiceRecord[]
  readonly conflict: boolean
}

interface InvoiceAggregate {
  readonly summary: TravelInvoiceSummary
  readonly duplicates: readonly DuplicateInvoiceGroup[]
  readonly unreadableFiles: readonly TravelFileRecord[]
  readonly unreadableRecordCount: number
  readonly unclassifiedFiles: readonly TravelFileRecord[]
  readonly paymentFiles: readonly TravelFileRecord[]
  readonly counted: readonly TravelInvoiceRecord[]
}

function aggregateInvoices(caseData: TravelAuditCase): InvoiceAggregate {
  const usable = caseData.invoices.filter(invoice => invoice.total !== null)
  const unreadableRecords = caseData.invoices.filter(invoice => invoice.total === null)
  const ordered = sorted(usable, invoice => [
    invoice.invoiceNo ?? '', invoice.category, String(invoice.total ?? ''), invoice.invoiceDate ?? '',
    String(invoice.page ?? ''), invoice.id,
  ].join('\u0000'))
  const grouped = new Map<string, TravelInvoiceRecord[]>()
  const counted: TravelInvoiceRecord[] = []
  for (const invoice of ordered) {
    const invoiceNo = invoice.invoiceNo?.trim() ?? ''
    if (invoiceNo === '') { counted.push(invoice); continue }
    const existing = grouped.get(invoiceNo)
    if (existing === undefined) { grouped.set(invoiceNo, [invoice]); counted.push(invoice); continue }
    existing.push(invoice)
  }
  const duplicates: DuplicateInvoiceGroup[] = []
  for (const [invoiceNo, records] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (records.length < 2) continue
    const totals = new Set(records.map(record => record.total))
    const categories = new Set(records.map(record => record.category))
    duplicates.push({ invoiceNo, records, conflict: totals.size > 1 || categories.size > 1 })
  }
  const byCategory: Record<'accommodation' | 'toll' | 'transport' | 'parking' | 'other', number> = {
    accommodation: 0, toll: 0, transport: 0, parking: 0, other: 0,
  }
  for (const invoice of counted) {
    if (invoice.total !== null) byCategory[invoice.category] = round2(byCategory[invoice.category] + invoice.total)
  }
  const summaryMax = Math.max(0, ...caseData.files.flatMap(file => (
    file.kind === 'toll-summary' && typeof file.summaryTotal === 'number' ? [file.summaryTotal] : []
  )))
  const toll = round2(Math.max(byCategory.toll, summaryMax))
  const total = round2(byCategory.accommodation + toll + byCategory.transport + byCategory.parking + byCategory.other)
  const unreadableFiles = caseData.files.filter(file => file.kind === 'invoice'
    && !caseData.invoices.some(invoice => invoice.fileId === file.id))
  const unreadableRecordCount = unreadableRecords.length
  return {
    summary: {
      invoiceCount: caseData.invoices.length,
      uniqueCount: counted.length,
      unreadableCount: unreadableRecordCount + unreadableFiles.length,
      total,
      accommodation: byCategory.accommodation,
      toll,
      transport: byCategory.transport,
      parking: byCategory.parking,
      other: byCategory.other,
    },
    duplicates,
    unreadableFiles,
    unreadableRecordCount,
    unclassifiedFiles: caseData.files.filter(file => file.kind === 'unclassified'),
    paymentFiles: caseData.files.filter(file => file.kind === 'payment'),
    counted,
  }
}

function componentSum(amounts: TravelClaimAmounts): number {
  const keys = Object.keys(amounts) as Array<keyof TravelClaimAmounts>
  return round2(keys.reduce<number>((total, key) => total + (amounts[key] ?? 0), 0))
}

function claimCell(caseData: TravelAuditCase, field: keyof NonNullable<TravelAuditCase['claim']>['evidence']): string[] {
  const claim = caseData.claim
  if (claim === null) return []
  const cell = claim.evidence[field]
  return cell === undefined ? [] : [`${claim.fileName}! ${cell}`]
}

function fileEvidence(files: readonly TravelFileRecord[]): string[] {
  const names = files.slice(0, 8).map(file => file.relativePath || file.name)
  if (files.length > names.length) names.push(`… +${files.length - names.length}`)
  return names
}

function findingBusiness(finding: TravelFinding): Record<string, unknown> {
  return {
    code: finding.code, status: finding.status, material: finding.material,
    params: finding.params, impact: finding.impact,
  }
}

function createContext(caseData: TravelAuditCase, standard: TravelStandardSnapshot | null) {
  const facts = resolveTravelFacts(caseData.claim, caseData.manual)
  const standardRow = findStandardRow(standard, facts.applicant)
  const flags = standardFlags(standardRow)
  const invoices = aggregateInvoices(caseData)
  const findings: TravelFinding[] = []
  let sequence = 0
  const add = (
    code: TravelFindingCode, status: TravelFindingStatus, material: boolean,
    params: Record<string, string | number>, evidence: readonly string[] = [], impact: number | null = null,
  ): void => {
    sequence += 1
    findings.push({ id: `${code}:${sequence}`, code, status, material, params, evidence, impact })
  }
  return { facts, standardRow, flags, invoices, findings, add }
}

/**
 * Evaluate one case with the fixed rules version. This function is pure apart from creating the run record.
 * The same business inputs, standard row, and invoices produce identical input and output digests regardless
 * of run id, timestamps, or evidence file names.
 * @param caseData - stored case, manual overrides, files, and extracted invoices.
 * @param standard - current standard workbook snapshot.
 * @param runId - id assigned by the store when this run is appended.
 * @param createdAt - timestamp assigned by the store.
 * @returns an immutable audit run.
 */
export function runTravelAudit(
  caseData: TravelAuditCase, standard: TravelStandardSnapshot | null, runId: string, createdAt: string,
): TravelAuditRun {
  const { facts, standardRow, flags, invoices, findings, add } = createContext(caseData, standard)
  const claim = caseData.claim
  const periodValid = inclusiveDayCount(facts.travelStart, facts.travelEnd) !== null

  if (facts.applicant === '') {
    add('applicant-missing', 'manual', true, {}, [])
  }
  if (standardRow !== null) {
    add('standard-matched', 'pass', false, {
      name: standardRow.name, department: standardRow.department, row: String(standardRow.sourceRow),
    }, [`报销标准! 第${standardRow.sourceRow}行`])
  } else if (facts.applicant !== '') {
    add('standard-missing', 'manual', true, { name: facts.applicant }, [])
  }

  if (!periodValid) {
    add('travel-period-missing', 'manual', true, {}, [])
  } else if (claim !== null && claim.periodStart !== '' && claim.periodEnd !== ''
    && (claim.periodStart !== facts.travelStart || claim.periodEnd !== facts.travelEnd)) {
    add('claim-period-mismatch', 'manual', true, {
      claimPeriod: `${claim.periodStart} ~ ${claim.periodEnd}`,
      travelPeriod: `${facts.travelStart} ~ ${facts.travelEnd}`,
    }, claimCell(caseData, 'total'))
  }

  const totalSum = componentSum(facts.amounts)
  const hasAmounts = (Object.entries(facts.amounts) as Array<[keyof TravelClaimAmounts, number | null]>)
    .some(([key, value]) => value !== null && (key !== 'other' || value !== 0))
  if (facts.claimedTotal === null) {
    add('claim-total-missing', 'manual', true, {}, [])
  } else if (!hasAmounts) {
    add('claim-items-missing', 'manual', true, { total: money(facts.claimedTotal) }, claimCell(caseData, 'total'))
  } else if (absDiff(facts.claimedTotal, totalSum) <= TRAVEL_AUDIT_RULES.claimSumTolerance) {
    add('claim-sum-ok', 'pass', false, { claimed: money(facts.claimedTotal), sum: money(totalSum) }, [
      ...claimCell(caseData, 'total'), ...claimCell(caseData, 'other'),
    ])
  } else {
    const diff = round2(facts.claimedTotal - totalSum)
    add('claim-sum-mismatch', 'fail', false, {
      claimed: money(facts.claimedTotal), sum: money(totalSum), diff: money(Math.abs(diff)),
    }, [...claimCell(caseData, 'total'), ...claimCell(caseData, 'other')], Math.max(0, diff))
  }

  if (facts.approvalTotal !== null && facts.claimedTotal !== null) {
    const diff = absDiff(facts.approvalTotal, facts.claimedTotal)
    if (diff <= TRAVEL_AUDIT_RULES.approvalTotalTolerance) {
      add('approval-total-ok', 'pass', false, { claimed: money(facts.claimedTotal), approval: money(facts.approvalTotal) })
    } else {
      add('approval-total-mismatch', 'fail', false, {
        claimed: money(facts.claimedTotal), approval: money(facts.approvalTotal), diff: money(diff),
      }, [], null)
    }
  }

  const days = inclusiveDayCount(facts.travelStart, facts.travelEnd)
  const meals = facts.amounts.meal
  if (meals !== null && standardRow !== null && standardRow.meal !== null && days !== null) {
    const expected = round2(standardRow.meal * days)
    const diff = absDiff(meals, expected)
    if (diff <= 0.01) add('meal-claim-ok', 'pass', false, { claimed: money(meals), expected: money(expected), days: String(days) })
    else add('meal-claim-mismatch', 'fail', false, {
      claimed: money(meals), expected: money(expected), days: String(days), standard: money(standardRow.meal),
      diff: money(diff),
    }, [], Math.max(0, round2(meals - expected)))
  }
  const transportSubsidy = facts.amounts.transportSubsidy
  if (transportSubsidy !== null && standardRow !== null && standardRow.transport !== null && days !== null) {
    const expected = round2(standardRow.transport * days)
    const diff = absDiff(transportSubsidy, expected)
    if (diff <= 0.01) {
      add('transport-subsidy-ok', 'pass', false, { claimed: money(transportSubsidy), expected: money(expected), days: String(days) })
    } else {
      add('transport-subsidy-mismatch', 'fail', false, {
        claimed: money(transportSubsidy), expected: money(expected), days: String(days),
        standard: money(standardRow.transport), diff: money(diff),
      }, [], Math.max(0, round2(transportSubsidy - expected)))
    }
  }

  const oilClaim = facts.amounts.oilSubsidy
  const kmClaim = facts.claimKm
  const kmApproval = facts.approvalKm
  if (kmClaim !== null && kmApproval !== null) {
    const diff = absDiff(kmClaim, kmApproval)
    if (diff <= 0.01) add('oil-km-ok', 'pass', false, { km: money(kmClaim) }, claimCell(caseData, 'km'))
    else {
      add('oil-km-mismatch', 'manual', true, {
        claimKm: money(kmClaim), approvalKm: money(kmApproval), diff: money(diff),
      }, claimCell(caseData, 'km'))
    }
  } else if (kmApproval === null && (kmClaim !== null || oilClaim !== null)) {
    add('oil-km-no-approval', 'manual', true, { claimKm: kmClaim === null ? '—' : money(kmClaim) }, claimCell(caseData, 'km'))
  }
  if (oilClaim === null) {
    if (kmClaim !== null || kmApproval !== null) {
      add('oil-claim-missing', 'manual', true, { km: money(kmApproval ?? kmClaim) }, claimCell(caseData, 'km'))
    }
  } else {
    const effectiveKm = kmApproval ?? kmClaim
    if (effectiveKm !== null) {
      const rate = flags.oilRatePerKm ?? TRAVEL_AUDIT_RULES.defaultOilRatePerKm
      const expectedOil = round2(effectiveKm * rate)
      const carEligible = flags.carAllowanceMonthly
      const separateCar = facts.amounts.carAllowance
      const hasSeparateCar = separateCar !== null && separateCar > 0
      const expectedComparable = round2(expectedOil + (!hasSeparateCar && carEligible !== null && carEligible > 0 ? carEligible : 0))
      const oilMatches = absDiff(oilClaim, expectedOil) <= TRAVEL_AUDIT_RULES.oilAmountTolerance
      const bundledMatches = !hasSeparateCar && carEligible !== null && carEligible > 0
        && absDiff(oilClaim, expectedOil + carEligible) <= TRAVEL_AUDIT_RULES.oilAmountTolerance
      if (oilMatches) {
        add('oil-claim-ok', 'pass', false, {
          claimed: money(oilClaim), km: money(effectiveKm), rate: String(rate), expected: money(expectedOil),
        }, [...claimCell(caseData, 'oilSubsidy'), ...claimCell(caseData, 'km')])
      } else if (bundledMatches) {
        add('oil-car-bundled-ok', 'pass', false, {
          claimed: money(oilClaim), km: money(effectiveKm), rate: String(rate), oil: money(expectedOil),
          car: money(carEligible),
        }, [...claimCell(caseData, 'oilSubsidy'), ...claimCell(caseData, 'km')])
      } else {
        const diff = round2(oilClaim - expectedComparable)
        add('oil-claim-mismatch', 'fail', false, {
          claimed: money(oilClaim), expected: money(expectedComparable), diff: money(Math.abs(diff)),
          km: money(effectiveKm), rate: String(rate),
        }, [...claimCell(caseData, 'oilSubsidy'), ...claimCell(caseData, 'km')], Math.max(0, diff))
      }
    }
  }

  const carClaim = facts.amounts.carAllowance
  if (carClaim !== null && carClaim > 0) {
    if (flags.ladderCarAllowance) {
      add('car-allowance-ladder-unverified', 'manual', true, { claimed: money(carClaim) }, claimCell(caseData, 'carAllowance'))
    } else if (flags.carAllowanceMonthly !== null) {
      const diff = absDiff(carClaim, flags.carAllowanceMonthly)
      if (diff <= 0.01) add('car-allowance-ok', 'pass', false, { claimed: money(carClaim) }, claimCell(caseData, 'carAllowance'))
      else {
        add('car-allowance-mismatch', 'fail', false, {
          claimed: money(carClaim), expected: money(flags.carAllowanceMonthly), diff: money(diff),
        }, claimCell(caseData, 'carAllowance'), Math.max(0, round2(carClaim - flags.carAllowanceMonthly)))
      }
    } else if (standardRow === null) {
      add('car-allowance-unsupported', 'manual', true, { claimed: money(carClaim) }, claimCell(caseData, 'carAllowance'))
    } else {
      add('car-allowance-unsupported', 'fail', false, { claimed: money(carClaim) }, claimCell(caseData, 'carAllowance'), round2(carClaim))
    }
  }

  const invoiceCoverageIncomplete = invoices.summary.unreadableCount > 0 || invoices.unclassifiedFiles.length > 0
  const tollClaim = facts.amounts.toll
  if (tollClaim !== null) {
    if (invoices.summary.toll > 0) {
      const diff = round2(tollClaim - invoices.summary.toll)
      if (diff > 0.01) {
        if (invoiceCoverageIncomplete) {
          add('toll-over-claim', 'manual', true, {
            claimed: money(tollClaim), invoices: money(invoices.summary.toll), diff: money(diff),
          }, claimCell(caseData, 'toll'))
        } else {
          add('toll-over-claim', 'fail', false, {
            claimed: money(tollClaim), invoices: money(invoices.summary.toll), diff: money(diff),
          }, claimCell(caseData, 'toll'), round2(diff))
        }
      } else {
        add('toll-within-invoices', 'pass', false, { claimed: money(tollClaim), invoices: money(invoices.summary.toll) })
      }
    } else if (tollClaim > 0) {
      add('toll-no-invoices', 'manual', true, { claimed: money(tollClaim) }, claimCell(caseData, 'toll'))
    }
    if (claim?.tollLineTotal != null && absDiff(tollClaim, claim.tollLineTotal) > TRAVEL_AUDIT_RULES.detailAmountTolerance) {
      add('toll-detail-mismatch', 'fail', false, {
        summary: money(tollClaim), detail: money(claim.tollLineTotal), diff: money(absDiff(tollClaim, claim.tollLineTotal)),
      }, [...claimCell(caseData, 'toll'), ...claimCell(caseData, 'tollLineTotal')], 0)
    }
  }

  const ticketsClaim = facts.amounts.transportTickets
  if (ticketsClaim !== null && ticketsClaim > 0) {
    if (invoices.summary.transport > 0) {
      const diff = round2(ticketsClaim - invoices.summary.transport)
      if (diff > 0.01) {
        if (invoiceCoverageIncomplete) {
          add('transport-tickets-over-claim', 'manual', true, {
            claimed: money(ticketsClaim), invoices: money(invoices.summary.transport), diff: money(diff),
          }, claimCell(caseData, 'transportTickets'))
        } else {
          add('transport-tickets-over-claim', 'fail', false, {
            claimed: money(ticketsClaim), invoices: money(invoices.summary.transport), diff: money(diff),
          }, claimCell(caseData, 'transportTickets'), round2(diff))
        }
      } else {
        add('transport-tickets-within', 'pass', false, { claimed: money(ticketsClaim), invoices: money(invoices.summary.transport) })
      }
    } else {
      add('transport-tickets-unverified', 'manual', true, { claimed: money(ticketsClaim) }, claimCell(caseData, 'transportTickets'))
    }
  }

  const claimedAccommodation = facts.amounts.accommodation
  if (claimedAccommodation !== null && claimedAccommodation > 0 && standardRow !== null
    && standardRow.accommodation !== null && facts.nights !== null) {
    const cap = round2(standardRow.accommodation * facts.nights)
    if (flags.hasAccommodationSurcharge) {
      add('accommodation-cap-unverified', 'manual', true, {
        claimed: money(claimedAccommodation), cap: money(cap), nights: String(facts.nights), standard: money(standardRow.accommodation),
      }, [`报销标准! 第${standardRow.sourceRow}行`])
    } else if (claimedAccommodation > cap + 0.01) {
      add('accommodation-over-cap', 'fail', false, {
        claimed: money(claimedAccommodation), cap: money(cap), nights: String(facts.nights), standard: money(standardRow.accommodation),
        diff: money(round2(claimedAccommodation - cap)),
      }, [`报销标准! 第${standardRow.sourceRow}行`, ...claimCell(caseData, 'accommodation')],
      round2(claimedAccommodation - cap))
    } else {
      add('accommodation-within-cap', 'pass', false, {
        claimed: money(claimedAccommodation), cap: money(cap), nights: String(facts.nights), standard: money(standardRow.accommodation),
      }, [`报销标准! 第${standardRow.sourceRow}行`, ...claimCell(caseData, 'accommodation')])
    }
  }

  if (flags.monthlyCap !== null && facts.claimedTotal !== null) {
    if (facts.claimedTotal > flags.monthlyCap + 0.01) {
      add('monthly-cap-exceeded', 'fail', false, {
        claimed: money(facts.claimedTotal), cap: money(flags.monthlyCap),
        diff: money(round2(facts.claimedTotal - flags.monthlyCap)),
      }, [`报销标准! 第${standardRow?.sourceRow ?? '?'}行`], round2(facts.claimedTotal - flags.monthlyCap))
    } else {
      add('monthly-cap-ok', 'pass', false, { claimed: money(facts.claimedTotal), cap: money(flags.monthlyCap) })
    }
  }

  if (invoices.summary.uniqueCount > 0 || invoices.summary.total > 0) {
    add('invoice-summary', 'pass', false, {
      uniqueCount: String(invoices.summary.uniqueCount), total: money(invoices.summary.total),
      accommodation: money(invoices.summary.accommodation), toll: money(invoices.summary.toll),
      transport: money(invoices.summary.transport), other: money(invoices.summary.other),
      unreadable: String(invoices.summary.unreadableCount),
    }, [
      ...caseData.files.filter(file => file.kind === 'toll-summary' && typeof file.summaryTotal === 'number').map(file => `${file.name}: ${money(file.summaryTotal ?? null)}`),
    ])
  }

  if (invoices.summary.unreadableCount > 0) {
    const names = [
      ...invoices.unreadableFiles.map(file => file.name),
      ...caseData.invoices.filter(invoice => invoice.total === null).map(invoice => invoice.fileName),
    ]
    add('invoice-unreadable', 'manual', true, { count: String(invoices.summary.unreadableCount) },
      [...new Set(names)].slice(0, 8))
  }
  if (invoices.duplicates.length > 0) {
    const conflict = invoices.duplicates.some(group => group.conflict)
    add('duplicate-invoice', 'manual', conflict, { count: String(invoices.duplicates.length) },
      invoices.duplicates.slice(0, 8).map(group => `${group.invoiceNo} ×${group.records.length}`))
  }

  if (invoices.unclassifiedFiles.length > 0) {
    add('unclassified-files', 'manual', false, { count: String(invoices.unclassifiedFiles.length) },
      fileEvidence(invoices.unclassifiedFiles))
  }
  if (invoices.paymentFiles.length > 0) {
    add('payment-unverified', 'manual', false, { count: String(invoices.paymentFiles.length) },
      fileEvidence(invoices.paymentFiles))
  }
  if ((facts.amounts.other ?? 0) > 0) {
    add('other-claim-unverified', 'manual', true, { amount: money(facts.amounts.other) }, claimCell(caseData, 'other'))
  }
  if ((facts.amounts.parking ?? 0) > 0) {
    add('parking-claim-unverified', 'manual', true, { amount: money(facts.amounts.parking) }, claimCell(caseData, 'parking'))
  }

  const hasFail = findings.some(finding => finding.status === 'fail')
  // Manual cautions stay visible, but an unreadable invoice prevents a clean pass; the reviewer must confirm that evidence.
  const hasCoreGap = facts.applicant.trim() === '' || facts.claimedTotal === null || !periodValid || standardRow === null
    || invoices.summary.unreadableCount > 0
  const conclusion: TravelConclusion = hasFail ? 'failed' : hasCoreGap ? 'needs-review' : 'passed'
  const adjustment = round2(findings.reduce((sum, finding) => sum + (finding.status === 'fail' && finding.impact !== null ? Math.max(0, finding.impact) : 0), 0))
  const claimedTotal = facts.claimedTotal
  const estimatedAdjustment = claimedTotal === null ? null : adjustment
  const estimatedPayable = claimedTotal === null ? null : round2(Math.max(0, claimedTotal - adjustment))

  const summaryTotals = caseData.files.filter(file => file.kind === 'toll-summary' && typeof file.summaryTotal === 'number').map(file => file.summaryTotal ?? 0)
  const inputShape = {
    workflowId: TRAVEL_AUDIT_WORKFLOW.id, workflowVersion: TRAVEL_AUDIT_WORKFLOW.version,
    rulesVersion: TRAVEL_AUDIT_WORKFLOW.rulesVersion, facts,
    standardRow, standardDigest: standard?.digest ?? null,
    invoices: sorted(invoices.counted, invoice => [invoice.category, String(invoice.total ?? ''), invoice.invoiceDate ?? '', invoice.invoiceNo ?? ''].join('\u0000')).map(invoice => ({
      category: invoice.category, total: invoice.total, invoiceDate: invoice.invoiceDate, invoiceNo: invoice.invoiceNo,
    })),
    summaryTotals: [...summaryTotals].sort((a, b) => a - b),
    fileKinds: sorted(caseData.files, file => file.kind).map(file => file.kind),
    unreadableCount: invoices.summary.unreadableCount,
    duplicateCount: invoices.duplicates.length,
    unclassifiedCount: invoices.unclassifiedFiles.length,
    paymentCount: invoices.paymentFiles.length,
  }
  const inputDigest = digestJson(inputShape)
  const findingDigestValue = findings.map(findingBusiness)
  const outputDigest = digestJson({
    conclusion, inputDigest, findings: findingDigestValue, claimedTotal, estimatedAdjustment, estimatedPayable,
    invoiceSummary: invoices.summary, standardDigest: standard?.digest ?? null,
  })
  const snapshotDigest = digestJson({
    workflowId: TRAVEL_AUDIT_WORKFLOW.id, version: TRAVEL_AUDIT_WORKFLOW.version,
    rulesVersion: TRAVEL_AUDIT_WORKFLOW.rulesVersion,
  })
  const standardOutput = digestJson({ standardRow, flags })
  const findingsDigest = digestJson(findingDigestValue)
  const steps: TravelAuditStep[] = [
    { id: 'snapshot', version: 1, inputDigest: snapshotDigest, outputDigest: inputDigest },
    { id: 'standard', version: 1, inputDigest: inputDigest, outputDigest: standardOutput },
    { id: 'evaluate', version: 1, inputDigest: standardOutput, outputDigest: findingsDigest },
    { id: 'summarize', version: 1, inputDigest: findingsDigest, outputDigest },
    { id: 'commit', version: 1, inputDigest: outputDigest, outputDigest },
  ]

  return {
    id: runId, caseId: caseData.id, workflowId: TRAVEL_AUDIT_WORKFLOW.id,
    workflowVersion: TRAVEL_AUDIT_WORKFLOW.version, rulesVersion: TRAVEL_AUDIT_WORKFLOW.rulesVersion,
    createdAt, conclusion, inputDigest, outputDigest, facts, standardRow,
    standardDigest: standard?.digest ?? null, invoiceSummary: invoices.summary, findings, steps,
    claimedTotal, estimatedAdjustment, estimatedPayable,
  }
}
