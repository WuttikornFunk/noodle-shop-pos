// T9.4 part 2: the strict parser of manager_export_day's answer.
import { describe, expect, it } from 'vitest'
import { BILL_ROW, EXPORT_HEADERS, exportFixture } from './fixture'
import { parseExportAnswer } from './parse'

type Raw = ReturnType<typeof exportFixture>

function bad(change: (raw: Raw) => void): void {
  const raw = exportFixture()
  change(raw)
  expect(parseExportAnswer(raw)).toBeNull()
}

describe('parseExportAnswer: a good answer', () => {
  it('reads every field', () => {
    const answer = parseExportAnswer(exportFixture())
    expect(answer).not.toBeNull()
    expect(answer!.day).toBe('2026-03-10')
    expect(answer!.serverNow).toBe(Date.parse('2026-03-10T12:34:56.789+00:00'))
    expect(answer!.files.map((f) => [f.key, f.filename, f.rowCount])).toEqual([
      ['bills', 'noodle-shop-2026-03-10-bills.csv', 1],
      ['items', 'noodle-shop-2026-03-10-items.csv', 0],
      ['payments', 'noodle-shop-2026-03-10-payments.csv', 0],
      ['cancellations', 'noodle-shop-2026-03-10-cancellations.csv', 0],
    ])
    expect(answer!.files[0].csv).toBe(`${EXPORT_HEADERS.bills}\r\n${BILL_ROW}\r\n`)
    expect(answer!.openBills).toEqual({ count: 2, oldestOpenedAt: '2026-03-09 19:05:00' })
    expect(answer!.voidedEarlier).toEqual([{ day: '2026-03-08', count: 1 }, { day: '2026-03-09', count: 2 }])
  })

  it('does not count lines of a csv (a new line inside a quoted field is fine)', () => {
    expect(parseExportAnswer(exportFixture())).not.toBeNull()
  })

  it('accepts a day with nothing: four header lines, no open bills, no warning', () => {
    const raw = exportFixture('2026-03-20')
    for (const f of raw.files) f.row_count = 0
    raw.files[0].csv = `${EXPORT_HEADERS.bills}\r\n`
    raw.open_bills = { count: 0, oldest_opened_at: null }
    raw.voided_earlier = []
    expect(parseExportAnswer(raw)).not.toBeNull()
  })

  it('accepts a leap day', () => {
    expect(parseExportAnswer(exportFixture('2028-02-29'))).not.toBeNull()
  })
})

describe('parseExportAnswer: refused (null)', () => {
  it.each([null, undefined, 'x', 3, [], true])('not an object: %j', (x) => {
    expect(parseExportAnswer(x)).toBeNull()
  })

  it('an extra or a missing key at the top', () => {
    bad((r) => Object.assign(r, { extra: 1 }))
    for (const key of ['day', 'server_now', 'files', 'open_bills', 'voided_earlier']) {
      bad((r) => delete (r as Record<string, unknown>)[key])
    }
  })

  it('day: not a date', () => {
    for (const day of ['2026-3-10', '2026-02-30', '2026-13-01', '10/03/2026', '', 20260310, null]) {
      const raw = exportFixture()
      ;(raw as Record<string, unknown>).day = day
      expect(parseExportAnswer(raw)).toBeNull()
    }
  })

  it('server_now: not a time', () => {
    for (const v of ['', 'soon', 5, null]) {
      const raw = exportFixture()
      ;(raw as Record<string, unknown>).server_now = v
      expect(parseExportAnswer(raw)).toBeNull()
    }
  })

  it('files: not four, wrong order, duplicate key, not an array', () => {
    bad((r) => r.files.pop())
    bad((r) => r.files.push({ ...r.files[0] }))
    bad((r) => r.files.reverse())
    bad((r) => ([r.files[1], r.files[2]] = [r.files[2], r.files[1]]))
    bad((r) => (r.files[1] = { ...r.files[0] }))
    bad((r) => ((r as Record<string, unknown>).files = { 0: r.files[0] }))
    bad((r) => ((r as Record<string, unknown>).files = null))
  })

  it('a file: an extra or a missing key', () => {
    bad((r) => Object.assign(r.files[2], { extra: true }))
    for (const key of ['key', 'filename', 'row_count', 'csv']) {
      bad((r) => delete (r.files[1] as Record<string, unknown>)[key])
    }
    bad((r) => ((r as Record<string, unknown>).files = [null, ...r.files.slice(1)]))
  })

  it('filename: not the agreed form', () => {
    for (const filename of [
      '../noodle-shop-2026-03-10-bills.csv',
      'noodle-shop-2026-03-10-bills.csv/../x',
      '/etc/noodle-shop-2026-03-10-bills.csv',
      'noodle-shop-2026-03-10-bills.csv ',
      ' noodle-shop-2026-03-10-bills.csv',
      'noodle-shop-2026-03-10-bills.CSV',
      'noodle-shop-2026-03-10-bills.csv\n',
      'noodle-shop-2026-03-10-bills.csv.exe',
      'noodle-shop-2026-3-10-bills.csv',
      'noodle-shop-2026-03-10-bill.csv',
      'noodle-shop-2026-03-10-bills.csv"; x=',
      'noodle-shop-2026-03-10-บิล.csv',
      'noodle-shop-2026-03-10-bills.csv\u0000',
      '',
      5,
    ]) {
      const raw = exportFixture()
      ;(raw.files[0] as Record<string, unknown>).filename = filename
      expect(parseExportAnswer(raw), JSON.stringify(filename)).toBeNull()
    }
  })

  it('filename: another day, or another file\'s key', () => {
    bad((r) => (r.files[0].filename = 'noodle-shop-2026-03-11-bills.csv'))
    bad((r) => (r.files[0].filename = 'noodle-shop-2026-03-10-items.csv'))
    bad((r) => (r.files[3].key = 'bills'))
    bad((r) => (r.files[0].key = 'other'))
  })

  it('row_count: negative, decimal, text, huge', () => {
    for (const n of [-1, 1.5, '1', null, NaN, Infinity, 2 ** 60, true]) {
      const raw = exportFixture()
      ;(raw.files[1] as Record<string, unknown>).row_count = n
      if (n === 0) continue
      expect(parseExportAnswer(raw), String(n)).toBeNull()
    }
  })

  it('csv: not text', () => {
    for (const csv of [null, 5, ['a'], {}, undefined]) {
      const raw = exportFixture()
      ;(raw.files[2] as Record<string, unknown>).csv = csv
      expect(parseExportAnswer(raw)).toBeNull()
    }
  })

  it('csv: starts with a BOM (the download adds it, the database never does)', () => {
    bad((r) => (r.files[1].csv = `﻿${r.files[1].csv}`))
  })

  it('csv: does not end with CRLF, is empty', () => {
    bad((r) => (r.files[1].csv = EXPORT_HEADERS.items))
    bad((r) => (r.files[1].csv = `${EXPORT_HEADERS.items}\n`))
    bad((r) => (r.files[1].csv = `${EXPORT_HEADERS.items}\r`))
    bad((r) => (r.files[1].csv = ''))
  })

  it('no rows: the csv must be the header line only', () => {
    bad((r) => (r.files[1].csv = `${EXPORT_HEADERS.items}\r\nextra line\r\n`))
    bad((r) => (r.files[2].csv = '\r\n'))
  })

  it('open_bills: not exactly {count, oldest_opened_at}, not matching', () => {
    bad((r) => Object.assign(r.open_bills, { extra: 1 }))
    bad((r) => delete (r.open_bills as Record<string, unknown>).count)
    bad((r) => delete (r.open_bills as Record<string, unknown>).oldest_opened_at)
    bad((r) => (r.open_bills.count = -1))
    bad((r) => (r.open_bills.count = 1.5))
    bad((r) => ((r.open_bills as Record<string, unknown>).count = '2'))
    bad((r) => (r.open_bills.count = 0)) // 0 bills but an oldest time
    bad((r) => (r.open_bills = { count: 3, oldest_opened_at: null })) // bills but no oldest time
    bad((r) => (r.open_bills.oldest_opened_at = '2026-03-09T19:05:00Z'))
    bad((r) => (r.open_bills.oldest_opened_at = '2026-03-09 25:05:00'))
    bad((r) => (r.open_bills.oldest_opened_at = '2026-02-30 10:00:00'))
    bad((r) => ((r as Record<string, unknown>).open_bills = null))
    bad((r) => ((r as Record<string, unknown>).open_bills = []))
  })

  it('voided_earlier: not a list, a bad day, a bad count, a duplicate day, wrong order, not earlier', () => {
    bad((r) => ((r as Record<string, unknown>).voided_earlier = null))
    bad((r) => ((r as Record<string, unknown>).voided_earlier = {}))
    bad((r) => (r.voided_earlier = [{ day: '2026-3-8', count: 1 }]))
    bad((r) => (r.voided_earlier = [{ day: '2026-03-08', count: 0 }]))
    bad((r) => (r.voided_earlier = [{ day: '2026-03-08', count: -1 }]))
    bad((r) => (r.voided_earlier = [{ day: '2026-03-08', count: 1.5 }]))
    bad((r) => ((r.voided_earlier[0] as Record<string, unknown>).count = '1'))
    bad((r) => Object.assign(r.voided_earlier[0], { extra: 1 }))
    bad((r) => delete (r.voided_earlier[0] as Record<string, unknown>).count)
    bad((r) => (r.voided_earlier = [{ day: '2026-03-08', count: 1 }, { day: '2026-03-08', count: 2 }])) // same day twice
    bad((r) => (r.voided_earlier = [{ day: '2026-03-09', count: 1 }, { day: '2026-03-08', count: 1 }])) // newest first
    bad((r) => (r.voided_earlier = [{ day: '2026-03-10', count: 1 }])) // the day itself is not "earlier"
    bad((r) => (r.voided_earlier = [{ day: '2026-03-11', count: 1 }])) // a later day
    bad((r) => ((r as Record<string, unknown>).voided_earlier = [null]))
  })

  it('does not repair: the very same answer with one wrong thing is null, not a partial answer', () => {
    const raw = exportFixture()
    raw.files[3].row_count = -1
    expect(parseExportAnswer(raw)).toBeNull()
  })
})
