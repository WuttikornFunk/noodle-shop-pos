// How the figures of a report are written and drawn. Pure. No amount and no
// percent is worked out here (D3): only names, order, and how high a bar is.

import type { Period } from './overview-controller'
import type { MonthFigures, SoldItem } from './report'
import { OVERVIEW_TEXT as T } from './texts'

const inUtc = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('th-TH', { timeZone: 'UTC', ...options })
const MONTH = inUtc({ month: 'long', year: 'numeric' })
const MONTH_SHORT = inUtc({ month: 'short' })
const MONTH_YEAR = inUtc({ month: 'short', year: 'numeric' })
const DAY_MONTH = inUtc({ day: 'numeric', month: 'short' })

const first = (month: string) => new Date(`${month}-01T00:00:00Z`)

/** 'YYYY-MM' as "ธันวาคม 2569" */
export const monthName = (month: string) => MONTH.format(first(month))
export const monthShort = (month: string) => MONTH_SHORT.format(first(month))

/** Two days of one month as "1–29 ธ.ค. 2569" */
export function dayRange(from: string, to: string): string {
  const [a, b] = [Number(from.slice(8)), Number(to.slice(8))]
  return `${a === b ? a : `${a}–${b}`} ${MONTH_YEAR.format(first(from.slice(0, 7)))}`
}

const utcDay = (day: string) => new Date(`${day}T00:00:00Z`)

/** 'YYYY' (Western) as "2569" */
export const yearName = (year: string) => String(Number(year) + 543)

/** What the day, month or year `at` is called. */
export function periodName(period: Period, at: string): string {
  if (period === 'day') return dayRange(at, at)
  return period === 'month' ? monthName(at) : T.yearOf(yearName(at))
}

/** Two days of one year as "1 ม.ค.–30 ธ.ค. 2569" */
export const yearRange = (from: string, to: string) =>
  `${from === to ? '' : `${DAY_MONTH.format(utcDay(from))}–`}${DAY_MONTH.format(utcDay(to))} ${yearName(to.slice(0, 4))}`

export function shiftDay(day: string, by: number): string {
  const d = utcDay(day)
  d.setUTCDate(d.getUTCDate() + by)
  return d.toISOString().slice(0, 10)
}

export const shiftYear = (year: string, by: number) => String(Number(year) + by)

export function shiftMonth(month: string, by: number): string {
  const d = first(month)
  d.setUTCMonth(d.getUTCMonth() + by)
  return d.toISOString().slice(0, 7)
}

/** 1,234 and −1,234 (a real minus sign) */
export const showNumber = (n: number) => n.toLocaleString('en-US').replace('-', '−')

export function compareText(percent: number | null): { text: string; tone: 'up' | 'down' | 'same' } {
  if (percent === null) return { text: 'เทียบไม่ได้', tone: 'same' }
  if (percent === 0) return { text: 'เท่าเดิม', tone: 'same' }
  return percent > 0
    ? { text: `▲ เพิ่มขึ้น ${showNumber(percent)}%`, tone: 'up' }
    : { text: `▼ ลดลง ${showNumber(-percent)}%`, tone: 'down' }
}

/**
 * Nothing that was sold has a cost. The database then adds up a profit of 0,
 * which is "not known" to the manager, not zero.
 */
export function allCostUnknown(r: { sales: number; salesUnknownCost: number }): boolean {
  return r.sales > 0 && r.salesUnknownCost === r.sales
}

/**
 * A month's bar: how high it is, in percent of the highest month, and the
 * weights of its parts (CSS shares the height out by them). Sold below its
 * cost: no profit part, and the bar is still as high as the sales.
 */
export function barParts(m: Pick<MonthFigures, 'sales' | 'knownCost' | 'salesUnknownCost' | 'grossProfit'>, top: number) {
  return {
    height: top > 0 ? (m.sales / top) * 100 : 0,
    parts: [
      { part: 'unknown' as const, weight: m.salesUnknownCost },
      { part: 'cost' as const, weight: m.knownCost },
      { part: 'profit' as const, weight: m.grossProfit },
    ].filter((p) => p.weight > 0),
  }
}

/** From the first hour with a bill to the last. */
export function hourRange<H extends { hour: number; bills: number }>(hours: readonly H[]): H[] {
  const busy = hours.filter((h) => h.bills > 0)
  return busy.length === 0 ? [] : hours.slice(busy[0].hour, busy[busy.length - 1].hour + 1)
}

export type SortBy = 'quantity' | 'sales' | 'profit'

export const valueOf = (i: SoldItem, by: SortBy) => (by === 'profit' ? i.grossProfit : i[by])

/** The highest first; a profit that is not known comes last. */
export function sortItems(items: readonly SoldItem[], by: SortBy): SoldItem[] {
  return [...items].sort((a, b) => (valueOf(b, by) ?? -Infinity) - (valueOf(a, by) ?? -Infinity) || b.sales - a.sales)
}
