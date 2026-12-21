/** Versioned standard and non-standard door price book rules shared by Host and browser. */

/** A standard model with a fixed size and unit price. */
export interface CadStandardPriceItem {
  readonly id: string
  readonly type: string
  readonly widthMm: number
  readonly heightMm: number
  /** Customer-facing quotation model. */
  readonly model: string
  /** CNY per door set. */
  readonly unitPrice: number
}

/** Explicit formula used when no standard item matches exactly. */
export interface CadNonStandardPriceRule {
  readonly id: string
  /** CNY per door set before the area charge. */
  readonly basePrice: number
  /** CNY per square metre of opening width × height. */
  readonly areaRatePerM2: number
  readonly minPrice: number
  readonly roundingUnit: number
}

/** Complete, hashable price book snapshot. */
export interface CadPriceBook {
  readonly id: string
  readonly version: string
  readonly title: string
  readonly currency: 'CNY'
  readonly isDemo: boolean
  readonly standard: readonly CadStandardPriceItem[]
  readonly nonStandard: CadNonStandardPriceRule
}

/** Minimal door fields needed by the pricing rules. */
export interface CadPricedDoorInput {
  readonly id: string
  readonly type: string
  readonly widthMm: number | null
  readonly heightMm: number | null
}

/** Price decision for one door row. */
export interface CadDoorPriceQuote {
  readonly doorId: string
  readonly classification: 'standard' | 'nonstandard'
  readonly model: string
  readonly unitPrice: number
  /** Standard item id, or the non-standard rule id. */
  readonly ruleId: string
}

/** Built-in demonstration price book. Replace with factory-confirmed prices before production use. */
export const DEMO_PRICE_BOOK: CadPriceBook = {
  id: 'demo-2026.1',
  version: '1',
  title: 'Demo door price book',
  currency: 'CNY',
  isDemo: true,
  standard: [
    { id: 'demo-m0921', type: 'M0921', widthMm: 900, heightMm: 2100, model: 'M0921', unitPrice: 1280 },
    { id: 'demo-m1021', type: 'M1021', widthMm: 1000, heightMm: 2100, model: 'M1021', unitPrice: 1380 },
    { id: 'demo-m1521', type: 'M1521', widthMm: 1500, heightMm: 2100, model: 'M1521', unitPrice: 1980 },
    { id: 'demo-fm1021', type: 'FM1021', widthMm: 1000, heightMm: 2100, model: 'FM1021', unitPrice: 2380 },
  ],
  nonStandard: {
    id: 'demo-nonstandard-v1', basePrice: 980, areaRatePerM2: 320, minPrice: 1200, roundingUnit: 10,
  },
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function normalizedType(value: string): string {
  return value.trim().toUpperCase()
}

/**
 * Price one door with an exact standard match, or the explicit non-standard formula when dimensions are known.
 * Missing width or height never produces a guessed price.
 * @param book - price book snapshot.
 * @param door - door type, width and height.
 * @returns the matching price decision, or null when width or height is missing.
 */
export function priceCadDoor(book: CadPriceBook, door: CadPricedDoorInput): CadDoorPriceQuote | null {
  const { widthMm, heightMm } = door
  if (widthMm === null || heightMm === null || widthMm <= 0 || heightMm <= 0) return null
  const type = normalizedType(door.type)
  const match = [...book.standard]
    .filter(item => normalizedType(item.type) === type && item.widthMm === widthMm && item.heightMm === heightMm)
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)[0]
  if (match !== undefined) {
    return {
      doorId: door.id, classification: 'standard', model: match.model, ruleId: match.id,
      unitPrice: roundMoney(match.unitPrice),
    }
  }
  const rule = book.nonStandard
  if (!(rule.roundingUnit > 0) || !(rule.basePrice >= 0) || !(rule.areaRatePerM2 >= 0)) return null
  const areaM2 = widthMm * heightMm / 1_000_000
  const raw = rule.basePrice + areaM2 * rule.areaRatePerM2
  const stepped = Math.ceil((raw / rule.roundingUnit) - 1e-9) * rule.roundingUnit
  const unitPrice = roundMoney(Math.max(rule.minPrice, stepped))
  return {
    doorId: door.id, classification: 'nonstandard', model: `NS-${type || 'DOOR'}-${Math.round(widthMm)}x${Math.round(heightMm)}`,
    ruleId: rule.id, unitPrice,
  }
}
