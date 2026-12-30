import { describe, expect, it } from 'vitest'
import { amountsOf, classifyExpenses, expensesNotice, fillFromPrevious, textsOf, type Amounts, type ExpensesChange } from './expenses'

const NONE: Amounts = { rent: null, wages: null, utilities: null, other: null }
const change: ExpensesChange = { month: '2026-12', expected: NONE, amounts: { ...NONE, rent: 12000, other: 0 } }
const answer = { month: '2026-12', changed: true, amounts: change.amounts, changed_at: '2026-12-29T10:00:00+07:00' }

describe('the four boxes', () => {
  it('an empty box is "not entered", 0 is 0', () => {
    expect(textsOf(change.amounts)).toEqual({ rent: '12000', wages: '', utilities: '', other: '0' })
    expect(amountsOf({ rent: '12000', wages: '', utilities: '', other: '0' })).toEqual(change.amounts)
  })

  it.each(['1.5', '-1', '๑๒', '10000001', ' '])('"%s" is no amount', (text) => {
    expect(amountsOf({ rent: text, wages: '', utilities: '', other: '' })).toBeNull()
  })

  it('"as last month" fills the empty boxes only', () => {
    const before: Amounts = { rent: 12000, wages: 25000, utilities: 0, other: null }
    expect(fillFromPrevious({ rent: '13000', wages: '', utilities: '', other: '' }, before)).toEqual({
      rent: '13000',
      wages: '25000',
      utilities: '0',
      other: '',
    })
  })
})

describe('the answer', () => {
  it('saved only when the database says these very amounts of this month', () => {
    expect(classifyExpenses({ data: answer, error: null }, change)).toBe('saved')
    expect(classifyExpenses({ data: { ...answer, changed: false, changed_at: null }, error: null }, change)).toBe('saved')
    for (const other of [
      null,
      { ...answer, month: '2026-11' },
      { ...answer, amounts: { ...change.amounts, rent: 1 } },
      { ...answer, changed_at: null },
      { ...answer, extra: 1 },
    ]) {
      expect(classifyExpenses({ data: other, error: null }, change)).toBe('unsure')
    }
  })

  it('refusals by their code, anything else is unsure', () => {
    const of = (code: string, message: string) => classifyExpenses({ data: null, error: { code, message } }, change)
    expect(of('P0001', 'expenses_changed')).toBe('expenses_changed')
    expect(of('P0001', 'staff_not_allowed')).toBe('not_allowed')
    expect(of('42501', 'x')).toBe('not_allowed')
    expect(of('', 'Failed to fetch')).toBe('unsure')
  })

  it('unsure can be sent again as it was; nothing else offers it', () => {
    expect(expensesNotice('unsure', change)).toMatchObject({ tone: 'error', retry: change })
    expect(expensesNotice('unsure', change).text).not.toContain('บันทึกแล้ว')
    expect(expensesNotice('saved', change)).toMatchObject({ tone: 'ok', retry: null })
    expect(expensesNotice('expenses_changed', change)).toMatchObject({ tone: 'warn', retry: null })
  })
})
