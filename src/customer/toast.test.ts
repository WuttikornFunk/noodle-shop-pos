import { describe, expect, it } from 'vitest'
import { TOAST_MS, visibleToast } from './toast'

// T5.3b polish: the short message ("ใส่ตะกร้าแล้ว", "บันทึกการแก้ไขแล้ว")
// belongs to the page it was announced for (the menu after adding, the cart
// after editing). It shows there for about 2 seconds, and never on another
// page, e.g. the next dish opened right away.

const MENU = '/t/abc'
const DISH = '/t/abc/item/5'

describe('visibleToast', () => {
  it('shown on its own page', () => {
    expect(visibleToast({ text: 'ใส่ตะกร้าแล้ว', path: MENU }, MENU)).toBe('ใส่ตะกร้าแล้ว')
  })

  it('not on another page (e.g. the dish page that announced it, or the next dish)', () => {
    expect(visibleToast({ text: 'ใส่ตะกร้าแล้ว', path: MENU }, DISH)).toBeNull()
  })

  it('a trailing slash is the same page', () => {
    expect(visibleToast({ text: 'ใส่ตะกร้าแล้ว', path: MENU }, `${MENU}/`)).toBe('ใส่ตะกร้าแล้ว')
  })

  it('no message -> nothing', () => {
    expect(visibleToast(null, MENU)).toBeNull()
  })

  it('lasts about 2 seconds', () => {
    expect(TOAST_MS).toBeGreaterThanOrEqual(1800)
    expect(TOAST_MS).toBeLessThanOrEqual(2200)
  })
})
