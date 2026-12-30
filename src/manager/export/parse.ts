// T9.4 part 2: the strict parser of manager_export_day's answer.
//
// Self-contained on purpose (no imports, erasable types only): the file can
// also run on its own in Node.
//
// Anything that is not exactly the agreed shape returns null; nothing is
// repaired or guessed, and a part of an answer is never returned.

export type ExportKey = 'bills' | 'items' | 'payments' | 'cancellations'

export type ExportFile = { key: ExportKey; filename: string; rowCount: number; csv: string }

export type ExportAnswer = {
  day: string
  serverNow: number
  files: ExportFile[]
  openBills: { count: number; oldestOpenedAt: string | null }
  voidedEarlier: { day: string; count: number }[]
}

export const EXPORT_KEYS: readonly ExportKey[] = ['bills', 'items', 'payments', 'cancellations']

/** The only file names the app accepts, parsed or downloaded. */
export const EXPORT_FILENAME = /^noodle-shop-(\d{4}-\d{2}-\d{2})-(bills|items|payments|cancellations)\.csv$/

type Obj = Record<string, unknown>

function isObj(x: unknown): x is Obj {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function hasExactKeys(x: Obj, keys: readonly string[]): boolean {
  const own = Object.keys(x)
  return own.length === keys.length && keys.every((k) => Object.hasOwn(x, k))
}

function isCountFrom(x: unknown, min: number): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= min
}

/** YYYY-MM-DD that is a real calendar date. */
export function isDay(x: unknown): x is string {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x)) return false
  const [y, m, d] = x.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}

/** Thai-time text "YYYY-MM-DD HH:MM:SS". */
function isThaiTime(x: unknown): x is string {
  if (typeof x !== 'string') return false
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(x)
  return m !== null && isDay(m[1]) && Number(m[2]) < 24 && Number(m[3]) < 60 && Number(m[4]) < 60
}

function parseFile(raw: unknown, key: ExportKey, day: string): ExportFile | null {
  if (!isObj(raw) || !hasExactKeys(raw, ['key', 'filename', 'row_count', 'csv'])) return null
  const { key: k, filename, row_count, csv } = raw
  if (k !== key) return null
  if (typeof filename !== 'string') return null
  const m = EXPORT_FILENAME.exec(filename)
  if (!m || m[1] !== day || m[2] !== key) return null
  if (!isCountFrom(row_count, 0)) return null
  if (typeof csv !== 'string') return null
  // The database never writes a BOM (the download adds it) and ends every line with CRLF.
  if (csv.startsWith('﻿') || !csv.endsWith('\r\n')) return null
  if (row_count === 0) {
    // Header line only. (Lines are never counted when rows exist: a quoted
    // field may hold a new line.)
    const header = csv.slice(0, -2)
    if (header === '' || /[\r\n]/.test(header)) return null
  }
  return { key, filename, rowCount: row_count, csv }
}

export function parseExportAnswer(raw: unknown): ExportAnswer | null {
  if (!isObj(raw) || !hasExactKeys(raw, ['day', 'server_now', 'files', 'open_bills', 'voided_earlier'])) return null
  const { day, server_now, files, open_bills, voided_earlier } = raw
  if (!isDay(day)) return null
  if (typeof server_now !== 'string') return null
  const serverNow = Date.parse(server_now)
  if (!Number.isFinite(serverNow)) return null

  if (!Array.isArray(files) || files.length !== EXPORT_KEYS.length) return null
  const parsedFiles: ExportFile[] = []
  for (let i = 0; i < EXPORT_KEYS.length; i++) {
    const file = parseFile(files[i], EXPORT_KEYS[i], day)
    if (!file) return null
    parsedFiles.push(file)
  }

  if (!isObj(open_bills) || !hasExactKeys(open_bills, ['count', 'oldest_opened_at'])) return null
  const { count, oldest_opened_at } = open_bills
  if (!isCountFrom(count, 0)) return null
  if (count === 0 ? oldest_opened_at !== null : !isThaiTime(oldest_opened_at)) return null

  if (!Array.isArray(voided_earlier)) return null
  const voidedEarlier: { day: string; count: number }[] = []
  for (const entry of voided_earlier) {
    if (!isObj(entry) || !hasExactKeys(entry, ['day', 'count'])) return null
    if (!isDay(entry.day) || !isCountFrom(entry.count, 1)) return null
    // Strictly earlier than the answer's day; oldest first, so strictly increasing (no duplicates).
    if (entry.day >= day) return null
    const last = voidedEarlier[voidedEarlier.length - 1]
    if (last && entry.day <= last.day) return null
    voidedEarlier.push({ day: entry.day, count: entry.count })
  }

  return {
    day,
    serverNow,
    files: parsedFiles,
    openBills: { count, oldestOpenedAt: oldest_opened_at as string | null },
    voidedEarlier,
  }
}
