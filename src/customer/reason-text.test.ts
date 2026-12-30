import { describe, expect, it } from 'vitest'
import { reasonText } from './reason-text'

// T5.3b: price_cart reason code -> the Thai text the customer reads.
// One table, here only. A raw code is never shown.

const OTHER = 'สั่งรายการนี้ไม่ได้ กรุณาแก้ไขหรือลบ'

describe('reasonText', () => {
  it.each([
    ['item_unavailable', 'หมดแล้ว'],
    ['variant_unavailable', 'หมดแล้ว'],
    ['option_unavailable', 'หมดแล้ว'],
    ['item_not_found', 'ไม่มีในเมนูแล้ว'],
    ['variant_not_sold', 'ไม่มีในเมนูแล้ว'],
    ['option_not_on_item', 'ไม่มีในเมนูแล้ว'],
    ['group_below_min', 'ยังเลือกไม่ครบ'],
    ['group_above_max', 'เลือกเกินที่กำหนด'],
    ['quantity_over_max', 'สั่งได้ไม่เกิน 50 ต่อรายการ'],
    ['invalid_note', 'หมายเหตุไม่ถูกต้อง'],
  ])('%s -> %s', (code, text) => {
    expect(reasonText(code)).toBe(text)
  })

  it('any future *_unavailable code -> "หมดแล้ว"', () => {
    expect(reasonText('group_unavailable')).toBe('หมดแล้ว')
  })

  it.each(['invalid_lines', 'duplicate_option', 'item_needs_confirm', 'something_new', '', null, undefined])(
    'anything else (%j) -> the general text, never the raw code',
    (code) => {
      expect(reasonText(code)).toBe(OTHER)
    },
  )
})
