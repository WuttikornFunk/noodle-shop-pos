// T9.4 part 3: what the export screen shows, worked out of the answer (pure).
import { describe, expect, it } from 'vitest'
import { parseExportAnswer } from './export/parse'
import { exportFixture } from './export/fixture'
import { fileSummaries, MIN_DAY, openBillsWarning, showDay, showThaiTime, thaiDay } from './export-view'

const answerOf = (change: (raw: ReturnType<typeof exportFixture>) => void = () => {}) => {
  const raw = exportFixture()
  change(raw)
  const answer = parseExportAnswer(raw)
  if (!answer) throw new Error('fixture')
  return answer
}

describe('thaiDay: the last day that can be picked, from server_now', () => {
  it('17:00 UTC and later is already the next day in Thailand', () => {
    expect(thaiDay(Date.parse('2026-03-10T17:30:00Z'))).toBe('2026-03-11')
    expect(thaiDay(Date.parse('2026-03-10T17:00:00Z'))).toBe('2026-03-11')
    expect(thaiDay(Date.parse('2026-03-10T16:59:59Z'))).toBe('2026-03-10')
  })

  it('crosses the month and the year', () => {
    expect(thaiDay(Date.parse('2026-12-31T18:00:00Z'))).toBe('2027-01-01')
  })

  it('the first day of the export is 1 Jan 2020', () => {
    expect(MIN_DAY).toBe('2020-01-01')
  })
})

describe('openBillsWarning: only for today (server_now, Thai time)', () => {
  it('today with open bills', () => {
    expect(openBillsWarning(answerOf())).toEqual({ count: 2, oldestOpenedAt: '2026-03-09 19:05:00' })
  })

  it('another day than today: none', () => {
    expect(openBillsWarning(answerOf((r) => (r.server_now = '2026-03-10T17:30:00+00:00')))).toBeNull()
  })

  it('no open bill: none', () => {
    expect(openBillsWarning(answerOf((r) => (r.open_bills = { count: 0, oldest_opened_at: null })))).toBeNull()
  })
})

describe('fileSummaries', () => {
  it('four sets in order with their row counts and nothing of the csv', () => {
    const list = fileSummaries(answerOf())
    expect(list).toEqual([
      { key: 'bills', rowCount: 1 },
      { key: 'items', rowCount: 0 },
      { key: 'payments', rowCount: 0 },
      { key: 'cancellations', rowCount: 0 },
    ])
  })
})

describe('Thai dates on screen, whatever the time zone of the phone', () => {
  it('a day', () => {
    expect(showDay('2026-03-08')).toBe('8 มี.ค. 2569')
  })

  it('a Thai time text is shown as written, not converted', () => {
    expect(showThaiTime('2026-03-09 19:05:00')).toBe('9 มี.ค. 19:05 น.')
  })
})
