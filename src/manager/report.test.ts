import { describe, expect, it } from 'vitest'
import { parseDayReport, parseReport, parseYearReport } from './report'
import { dayAnswer, reportAnswer, yearAnswer } from './report-fixture'
import { allCostUnknown, barParts, compareText, dayRange, hourRange, monthName, monthShort, periodName, shiftDay, shiftMonth, shiftYear, showNumber, sortItems, yearRange } from './report-view'

const report = (change: (raw: ReturnType<typeof reportAnswer>) => void = () => {}) => {
  const raw = reportAnswer()
  change(raw)
  const parsed = parseReport(raw)
  if (!parsed) throw new Error('fixture')
  return parsed
}

describe('parseReport', () => {
  it('reads the answer as it came; null stays null', () => {
    const r = report()
    expect(r).toMatchObject({ month: '2026-12', complete: false, sales: 1000, grossProfit: 500, netProfit: null })
    expect(r.expenses).toMatchObject({ amounts: { rent: null, wages: null, utilities: null, other: null }, total: null })
    expect(r.previousExpenses).toMatchObject({ amounts: { rent: 12000, wages: 25000, utilities: 0, other: null }, missing: ['other'] })
    expect(r.compare).toMatchObject({ from: '2026-11-01', to: '2026-11-29', salesPercent: 25, billsPercent: null })
    expect(r.months).toHaveLength(6)
    expect(r.days).toHaveLength(29)
    expect(r.days[9]).toEqual({ date: '2026-12-10', sales: 700, bills: 7 })
    expect(r.items[2]).toMatchObject({ itemId: null, grossProfit: null, profitPerPiece: null })
  })

  it('a loss is a figure too', () => {
    expect(report((r) => (r.gross_profit = -5)).grossProfit).toBe(-5)
  })

  it.each<[string, (raw: ReturnType<typeof reportAnswer> & Record<string, unknown>) => void]>([
    ['a missing field', (r) => delete (r as Partial<typeof r>).sales],
    ['an extra field', (r) => (r.extra = 1)],
    ['a price that is text', (r) => (r.sales = '1000' as never)],
    ['a fraction of a baht', (r) => (r.gross_profit = 1.5)],
    ['five months', (r) => r.months.pop()],
    ['a day missing', (r) => r.days.pop()],
    ['days out of order', (r) => r.days.reverse()],
    ['a day of another month', (r) => (r.days[0].date = '2026-11-01')],
    ['an hour missing', (r) => r.hours.pop()],
    ['hours out of order', (r) => r.hours.reverse()],
    ['a month that is none', (r) => (r.month = '2026-13')],
    ['an unknown expense', (r) => (r.expenses.missing = ['gas'])],
    ['negative sales', (r) => (r.sales = -1)],
  ])('%s: not a report', (_name, change) => {
    const raw = reportAnswer()
    change(raw)
    expect(parseReport(raw)).toBeNull()
  })

  it.each([null, undefined, [], 'x', {}])('%s: not a report', (raw) => {
    expect(parseReport(raw)).toBeNull()
  })
})

describe('parseDayReport', () => {
  it('reads the answer as it came', () => {
    const r = parseDayReport(dayAnswer())!
    expect(r).toMatchObject({ day: '2026-12-29', complete: false, sales: 1000, grossProfit: 500, averageBill: 100 })
    expect(r.compare).toEqual({ day: '2026-12-28', salesPercent: 25, grossProfitPercent: -9, billsPercent: null, averageBillPercent: 0 })
    expect(r.hours[13]).toEqual({ hour: 13, bills: 3, sales: 600 })
    expect(r.items).toHaveLength(3)
    expect(r.categories).toHaveLength(2)
  })

  it.each<[string, (raw: ReturnType<typeof dayAnswer> & Record<string, unknown>) => void]>([
    ['a missing field', (r) => delete (r as Partial<typeof r>).items],
    ['an extra field', (r) => (r.extra = 1)],
    ['a day that is none', (r) => (r.day = '2026-02-30')],
    ['an hour missing', (r) => r.hours.pop()],
    ['hours with an average', (r) => Object.assign(r.hours[0], { average: 0 })],
    ['a fraction of a baht', (r) => (r.hours[11].sales = 0.5)],
    ['compared with no day', (r) => (r.compare.day = '')],
  ])('%s: not a report', (_name, change) => {
    const raw = dayAnswer()
    change(raw)
    expect(parseDayReport(raw)).toBeNull()
  })
})

describe('parseYearReport', () => {
  it('reads the answer as it came; null stays null', () => {
    const r = parseYearReport(yearAnswer())!
    expect(r).toMatchObject({ year: '2026', from: '2026-01-01', to: '2026-12-29', expenses: 300, netProfit: null, monthsMissingExpenses: ['2026-12'] })
    expect(r.compare).toMatchObject({ from: '2025-01-01', to: '2025-12-29', salesPercent: 25 })
    expect(r.months).toHaveLength(12)
    expect(r.months[10]).toMatchObject({ month: '2026-11', sales: 600, expenses: 300, netProfit: 100 })
  })

  it.each<[string, (raw: ReturnType<typeof yearAnswer> & Record<string, unknown>) => void]>([
    ['a missing field', (r) => delete (r as Partial<typeof r>).net_profit],
    ['an extra field', (r) => (r.extra = 1)],
    ['a year that is text', (r) => (r.year = '2026' as never)],
    ['eleven months', (r) => r.months.pop()],
    ['months out of order', (r) => r.months.reverse()],
    ['the months of another year', (r) => (r.year = 2025)],
    ['a missing month that is none', (r) => (r.months_missing_expenses = ['December'])],
  ])('%s: not a report', (_name, change) => {
    const raw = yearAnswer()
    change(raw)
    expect(parseYearReport(raw)).toBeNull()
  })

  it.each([null, undefined, [], 'x', {}])('%s: neither a day nor a year', (raw) => {
    expect([parseDayReport(raw), parseYearReport(raw)]).toEqual([null, null])
  })
})

describe('what the figures are called', () => {
  it('a day, a month and a year; the step to the next', () => {
    expect(periodName('day', '2026-12-09')).toBe('9 ธ.ค. 2569')
    expect(periodName('month', '2026-12')).toBe('ธันวาคม 2569')
    expect(periodName('year', '2026')).toBe('ปี 2569')
    expect(yearRange('2026-01-01', '2026-12-29')).toBe('1 ม.ค.–29 ธ.ค. 2569')
    expect(yearRange('2026-01-01', '2026-01-01')).toBe('1 ม.ค. 2569')
    expect([shiftDay('2026-12-31', 1), shiftDay('2024-03-01', -1), shiftYear('2026', -1)]).toEqual(['2027-01-01', '2024-02-29', '2025'])
  })


  it('months and days in Thai, whatever the time zone of the phone', () => {
    expect(monthName('2026-12')).toBe('ธันวาคม 2569')
    expect(monthShort('2026-12')).toBe('ธ.ค.')
    expect(dayRange('2026-12-01', '2026-12-29')).toBe('1–29 ธ.ค. 2569')
    expect(dayRange('2026-12-01', '2026-12-01')).toBe('1 ธ.ค. 2569')
    expect([shiftMonth('2026-12', 1), shiftMonth('2026-01', -1), shiftMonth('2026-07', -1)]).toEqual(['2027-01', '2025-12', '2026-06'])
  })

  it('numbers with commas, a real minus', () => {
    expect([showNumber(1234567), showNumber(0), showNumber(-1234)]).toEqual(['1,234,567', '0', '−1,234'])
  })

  it('the change is the database’s percent; none = said, never 0%', () => {
    expect(compareText(25)).toEqual({ text: '▲ เพิ่มขึ้น 25%', tone: 'up' })
    expect(compareText(-9)).toEqual({ text: '▼ ลดลง 9%', tone: 'down' })
    expect(compareText(0)).toEqual({ text: 'เท่าเดิม', tone: 'same' })
    expect(compareText(null)).toEqual({ text: 'เทียบไม่ได้', tone: 'same' })
  })

  it('nothing sold has a cost: that is not a profit of 0', () => {
    expect(allCostUnknown({ sales: 500, salesUnknownCost: 500 })).toBe(true)
    expect(allCostUnknown({ sales: 500, salesUnknownCost: 499 })).toBe(false)
    expect(allCostUnknown({ sales: 0, salesUnknownCost: 0 })).toBe(false)
  })
})

describe('the drawings', () => {
  it('a month: its height in percent of the best month, its parts by their amounts', () => {
    const { months } = report()
    expect(barParts(months[5], 2000)).toEqual({
      height: 50,
      parts: [
        { part: 'unknown', weight: 200 },
        { part: 'cost', weight: 300 },
        { part: 'profit', weight: 500 },
      ],
    })
    expect(barParts(months[0], 2000)).toEqual({ height: 0, parts: [] })
    expect(barParts(months[0], 0)).toEqual({ height: 0, parts: [] })
  })

  it('sold below its cost: the bar is still as high as the sales', () => {
    expect(barParts({ sales: 100, knownCost: 130, salesUnknownCost: 0, grossProfit: -30 }, 100)).toEqual({
      height: 100,
      parts: [{ part: 'cost', weight: 130 }],
    })
  })

  it('hours: from the first with a bill to the last', () => {
    expect(hourRange(report().hours).map((h) => h.hour)).toEqual([11, 12, 13])
    expect(hourRange(report((r) => r.hours.forEach((h) => (h.bills = 0))).hours)).toEqual([])
  })

  it('best sellers by pieces, sales or profit; an unknown profit is last', () => {
    const { items } = report()
    expect(sortItems(items, 'quantity').map((i) => i.name)).toEqual(['จานขายดี', 'จานกำไรดี', 'จานเก่า'])
    expect(sortItems(items, 'profit').map((i) => i.name)).toEqual(['จานกำไรดี', 'จานขายดี', 'จานเก่า'])
  })
})
