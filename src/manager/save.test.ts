// T2.4 part 2: one change from the press to the notice. Success only for an
// answer the strict parser accepts; every other result is told apart, and the
// menu is loaded again after each.
import { describe, expect, it, vi } from 'vitest'
import type { Change } from './menu'
import {
  classifyChange,
  createSaver,
  noticeFor,
  parsePriceText,
  priceInRange,
  rpcFor,
  sendChange,
  type ChangeOutcome,
  type SaveState,
} from './save'
import { MANAGER_TEXT as T } from './texts'

const AT = '2026-12-11T09:30:00+07:00'
const price: Change = { type: 'price', kind: 'variant', id: 100, expected: 50, price: 55 }
const optionPrice: Change = { type: 'price', kind: 'option', id: 50, expected: 0, price: 5 }
const off: Change = { type: 'available', kind: 'option', id: 50, expected: true, available: false }
const on: Change = { type: 'available', kind: 'item', id: 10, expected: false, available: true }
const saved = { kind: 'variant', id: 100, changed: true, price: 55, changed_at: AT }
const dbError = (message: string, code = 'P0001') => ({ data: null, error: { code, message } })

describe('rpcFor', () => {
  it('price: the value read from the database is the expected one', () => {
    expect(rpcFor(price)).toEqual({
      fn: 'manager_set_price',
      args: { p_kind: 'variant', p_id: 100, p_expected_price: 50, p_price: 55 },
    })
  })

  it('on / off', () => {
    expect(rpcFor(off)).toEqual({
      fn: 'manager_set_available',
      args: { p_kind: 'option', p_id: 50, p_expected: true, p_available: false },
    })
  })
})

describe('classifyChange', () => {
  it('a well-formed answer = saved', () => {
    expect(classifyChange({ data: saved, error: null }, price)).toEqual({ kind: 'saved' })
    expect(classifyChange({ data: { ...saved, changed: false, changed_at: null }, error: null }, price)).toEqual({
      kind: 'saved',
    })
  })

  it.each<[string, { data?: unknown; error?: unknown }, ChangeOutcome['kind']]>([
    ['menu_changed', dbError('menu_changed'), 'menu_changed'],
    ['invalid_price', dbError('invalid_price', '22023'), 'invalid_price'],
    ['staff_not_allowed', dbError('staff_not_allowed'), 'not_allowed'],
    ['no execute right', dbError('permission denied for function', '42501'), 'not_allowed'],
    ['another reason code', dbError('menu_row_not_found'), 'unsure'],
    ['a reason code with another sqlstate', dbError('menu_changed', 'XX000'), 'unsure'],
    ['network', { data: null, error: { message: 'TypeError: Failed to fetch' } }, 'unsure'],
    ['an error that is not an object', { data: null, error: 'boom' }, 'unsure'],
    ['no data', { data: null, error: null }, 'unsure'],
    ['a garbled answer', { data: { ok: true }, error: null }, 'unsure'],
  ])('%s -> %s', (_l, result, kind) => {
    expect(classifyChange(result, price).kind).toBe(kind)
  })
})

describe('sendChange', () => {
  const client = (answer: () => Promise<{ data: unknown; error: unknown }>) => {
    const rpc = vi.fn(() => ({ abortSignal: () => answer() }))
    return { client: { rpc }, rpc }
  }

  it('calls the function of the change', async () => {
    const c = client(async () => ({ data: saved, error: null }))
    await expect(sendChange(c.client, price)).resolves.toEqual({ kind: 'saved' })
    expect(c.rpc).toHaveBeenCalledWith('manager_set_price', rpcFor(price).args)
  })

  it('a thrown request (network, time limit) = unsure', async () => {
    const c = client(async () => {
      throw new Error('aborted')
    })
    await expect(sendChange(c.client, price)).resolves.toEqual({ kind: 'unsure' })
  })
})

describe('noticeFor', () => {
  it('saved', () => {
    expect(noticeFor({ kind: 'saved' }, price)).toEqual({ tone: 'ok', text: T.saved, retry: null })
  })

  it('saved after switching off: says that orders already sent stay', () => {
    expect(noticeFor({ kind: 'saved' }, off).text).toBe(`${T.saved} · ${T.ordersKept}`)
    expect(noticeFor({ kind: 'saved' }, on).text).toBe(T.saved)
    expect(T.ordersKept).toBe('ออเดอร์ที่ส่งแล้วไม่ถูกยกเลิก')
  })

  it('menu_changed', () => {
    expect(noticeFor({ kind: 'menu_changed' }, price)).toEqual({ tone: 'warn', text: T.menuChanged, retry: null })
    expect(T.menuChanged).toBe('มีการแก้ก่อนหน้านี้ ตรวจค่าปัจจุบันแล้วลองใหม่')
  })

  it('invalid_price: the range of the row', () => {
    expect(noticeFor({ kind: 'invalid_price' }, price).text).toBe('ราคาต้องเป็นเลข 1–1000 บาท')
    expect(noticeFor({ kind: 'invalid_price' }, optionPrice).text).toBe('ราคาต้องเป็นเลข 0–1000 บาท')
  })

  it('not allowed', () => {
    expect(noticeFor({ kind: 'not_allowed' }, price)).toEqual({ tone: 'error', text: 'บัญชีนี้ไม่มีสิทธิ์แล้ว', retry: null })
  })

  it('unsure: never success, with the same change to try again', () => {
    const notice = noticeFor({ kind: 'unsure' }, price)
    expect(notice).toEqual({ tone: 'error', text: 'ยังไม่ทราบว่าบันทึกหรือไม่', retry: price })
    expect(notice.text).not.toContain(T.saved)
  })
})

const flush = () => new Promise((resolve) => setTimeout(resolve))

function harness(outcome: ChangeOutcome) {
  const log: string[] = []
  const states: SaveState[] = []
  let answer: () => void = () => {}
  let loaded: () => void = () => {}
  const send = vi.fn(
    () =>
      new Promise<ChangeOutcome>((resolve) => {
        log.push('send')
        answer = () => resolve(outcome)
      }),
  )
  const reload = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        log.push('reload')
        loaded = () => resolve()
      }),
  )
  const saver = createSaver({ send, reload, onState: (s) => states.push(s) })
  return { saver, send, states, log, answer: () => answer(), loaded: () => loaded() }
}

describe('createSaver', () => {
  it.each<ChangeOutcome['kind']>(['saved', 'menu_changed', 'invalid_price', 'not_allowed', 'unsure'])(
    '%s: saving until the database answered and the menu was loaded again',
    async (kind) => {
      const h = harness({ kind })
      const done = h.saver.save(price)
      expect(h.states.at(-1)).toEqual({ saving: price, notice: null })
      h.answer()
      await flush()
      expect(h.log).toEqual(['send', 'reload'])
      expect(h.states.at(-1)).toEqual({ saving: price, notice: null })
      h.loaded()
      await done
      expect(h.states.at(-1)).toEqual({ saving: null, notice: noticeFor({ kind }, price) })
    },
  )

  it('a second press while saving does nothing', async () => {
    const h = harness({ kind: 'saved' })
    const done = h.saver.save(price)
    void h.saver.save(price)
    void h.saver.save(off)
    expect(h.send).toHaveBeenCalledTimes(1)
    h.answer()
    await flush()
    h.loaded()
    await done
    void h.saver.save(off)
    expect(h.send).toHaveBeenCalledTimes(2)
  })

  it('the notice can be closed', async () => {
    const h = harness({ kind: 'unsure' })
    const done = h.saver.save(price)
    h.answer()
    await flush()
    h.loaded()
    await done
    h.saver.dismiss()
    expect(h.states.at(-1)).toEqual({ saving: null, notice: null })
  })
})

describe('the price box', () => {
  it.each<[string, number | null]>([
    ['0', 0],
    ['55', 55],
    ['1000', 1000],
    ['', null],
    ['5.5', null],
    ['-1', null],
    ['1e3', null],
    ['๕๕', null],
    [' 5', null],
  ])('"%s" -> %s', (text, value) => {
    expect(parsePriceText(text)).toBe(value)
  })

  it('variant 1-1000, option 0-1000', () => {
    expect([0, 1, 1000, 1001].map((n) => priceInRange('variant', n))).toEqual([false, true, true, false])
    expect([0, 1000, 1001].map((n) => priceInRange('option', n))).toEqual([true, true, false])
  })
})
