// T9.4 part 3: what the export screen shows, worked out of the answer. Pure.
//
// Days and times are Thai ones from the database. Nothing here depends on the
// clock or the time zone of the phone.

import type { ExportAnswer, ExportKey } from './export/parse'

/** The database refuses earlier days (manager_export_day). */
export const MIN_DAY = '2020-01-01'

const THAI_DAY = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Bangkok',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** The Thai calendar day (YYYY-MM-DD) of an instant. */
export function thaiDay(ms: number): string {
  const parts = THAI_DAY.formatToParts(ms)
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** A warning for today's files only: open bills are not in them. */
export function openBillsWarning(answer: ExportAnswer): { count: number; oldestOpenedAt: string } | null {
  const { count, oldestOpenedAt } = answer.openBills
  if (count === 0 || oldestOpenedAt === null || answer.day !== thaiDay(answer.serverNow)) return null
  return { count, oldestOpenedAt }
}

/** Name and row count only: the csv text never reaches the screen. */
export function fileSummaries(answer: ExportAnswer): { key: ExportKey; rowCount: number }[] {
  return answer.files.map(({ key, rowCount }) => ({ key, rowCount }))
}

// A date written as UTC and shown as UTC stays the same date everywhere.
const DAY_TEXT = new Intl.DateTimeFormat('th-TH', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
const DAY_MONTH = new Intl.DateTimeFormat('th-TH', { timeZone: 'UTC', day: 'numeric', month: 'short' })

function utcDate(day: string): Date {
  return new Date(`${day}T00:00:00Z`)
}

export function showDay(day: string): string {
  return DAY_TEXT.format(utcDate(day))
}

/** "YYYY-MM-DD HH:MM:SS" (already Thai time) as "9 มี.ค. 19:05 น.". */
export function showThaiTime(text: string): string {
  return `${DAY_MONTH.format(utcDate(text.slice(0, 10)))} ${text.slice(11, 16)} น.`
}
