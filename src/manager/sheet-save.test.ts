// The price and the cost are two savings. The manager is always told which of
// them is in.
import { describe, expect, it, vi } from 'vitest'
import { classifyCost, parseCosts, type CostChange } from './costs'
import type { Change } from './menu'
import { sendSheet, sheetNotice, type SheetChange } from './sheet-save'

type PriceChange = Extract<Change, { type: 'price' }>
const price: PriceChange = { type: 'price', kind: 'variant', id: 1, expected: 50, price: 55 }
const cost: CostChange = { kind: 'variant', id: 1, expected: null, cost: 20 }
const both: SheetChange = { type: 'sheet', kind: 'variant', id: 1, price, cost }

function run(p: string, c: string, change: SheetChange = both) {
  const sendPrice = vi.fn(async () => ({ kind: p }) as never)
  const sendCost = vi.fn(async () => c as never)
  return { sendPrice, sendCost, outcome: sendSheet(change, { price: sendPrice, cost: sendCost }) }
}

describe('the price first, then the cost', () => {
  it('both in', async () => {
    const r = run('saved', 'saved')
    expect(await r.outcome).toEqual({ price: 'saved', cost: 'saved' })
    expect(sheetNotice(await r.outcome, both)).toMatchObject({ tone: 'ok', retry: null })
  })

  it('the price in, the cost refused: said, and only the cost is left', async () => {
    const notice = sheetNotice(await run('saved', 'cost_changed').outcome, both)
    expect(notice.tone).toBe('warn')
    expect(notice.text).toContain('บันทึกราคาแล้ว แต่ต้นทุนยังไม่ได้บันทึก')
    expect(notice.retry).toBeNull()
  })

  it('the price in, no answer about the cost: only the cost is sent again', async () => {
    const notice = sheetNotice(await run('saved', 'unsure').outcome, both)
    expect(notice.tone).toBe('error')
    expect(notice.text).toContain('บันทึกราคาแล้ว แต่ยังไม่ทราบว่าต้นทุนบันทึกหรือไม่')
    expect(notice.retry).toEqual({ ...both, price: null })
  })

  it.each(['menu_changed', 'invalid_price', 'not_allowed', 'unsure'])('price %s: the cost is not sent, and that is said', async (kind) => {
    const r = run(kind, 'saved')
    const outcome = await r.outcome
    expect(outcome).toEqual({ price: kind, cost: 'not_sent' })
    expect(r.sendCost).not.toHaveBeenCalled()
    const notice = sheetNotice(outcome, both)
    expect(notice.text).toContain('ต้นทุนยังไม่ได้บันทึก')
    expect(notice.text).not.toContain('บันทึกแล้ว')
    expect(notice.retry).toEqual(kind === 'unsure' ? both : null)
  })

  it('one of them changed: only that one is sent, nothing about the other', async () => {
    const onlyCost: SheetChange = { ...both, price: null }
    const c = run('saved', 'saved', onlyCost)
    expect(await c.outcome).toEqual({ price: null, cost: 'saved' })
    expect(c.sendPrice).not.toHaveBeenCalled()
    expect(sheetNotice(await c.outcome, onlyCost).text).toBe('บันทึกแล้ว')
    const onlyPrice: SheetChange = { ...both, cost: null }
    const p = run('unsure', 'saved', onlyPrice)
    expect(sheetNotice(await p.outcome, onlyPrice)).toMatchObject({ text: 'ยังไม่ทราบว่าบันทึกหรือไม่', retry: onlyPrice })
  })
})

describe('costs from the database', () => {
  const at = '2026-12-29T10:00:00+07:00'
  const raw = () => ({
    server_now: at,
    variants: [
      { variant_id: 1, price: 50, cost: 20 as number | null, profit: 30 as number | null, last_change: { by_name: 'ก', at } as unknown },
      { variant_id: 2, price: 50, cost: null, profit: null, last_change: null },
    ],
    options: [{ option_id: 1, price: 10, cost: 12, profit: -2, last_change: null }],
  })

  it('not entered is null, never 0; a loss stays a loss', () => {
    const costs = parseCosts(raw())!
    expect(costs.variant.get(1)).toMatchObject({ cost: 20, profit: 30 })
    expect(costs.variant.get(2)).toEqual({ cost: null, profit: null, lastChange: null })
    expect(costs.option.get(1)).toMatchObject({ cost: 12, profit: -2 })
  })

  it('a cost without a profit, or a row twice: not an answer', () => {
    const half = raw()
    half.variants[0].profit = null
    expect(parseCosts(half)).toBeNull()
    const twice = raw()
    twice.variants[1].variant_id = 1
    expect(parseCosts(twice)).toBeNull()
  })

  it('manager_set_cost: this row, this cost', () => {
    const answer = { kind: 'variant', id: 1, changed: true, cost: 20, price: 55, profit: 35, changed_at: at }
    expect(classifyCost({ data: answer, error: null }, cost)).toBe('saved')
    expect(classifyCost({ data: { ...answer, cost: 21 }, error: null }, cost)).toBe('unsure')
    expect(classifyCost({ data: { ...answer, id: 2 }, error: null }, cost)).toBe('unsure')
    expect(classifyCost({ data: null, error: { code: 'P0001', message: 'cost_changed' } }, cost)).toBe('cost_changed')
    expect(classifyCost({ data: null, error: { code: '22023', message: 'invalid_cost' } }, cost)).toBe('invalid_cost')
    expect(classifyCost({ data: null, error: { code: 'P0001', message: 'staff_not_allowed' } }, cost)).toBe('not_allowed')
    expect(classifyCost({ data: null, error: { code: 'x', message: 'x' } }, cost)).toBe('unsure')
  })
})
