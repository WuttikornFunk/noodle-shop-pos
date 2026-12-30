import { describe, expect, it } from 'vitest'
import type { LineDisplay } from './cart'
import { lineDetails } from './line-details'

// T5.3b polish: the option lines under a dish in the cart.
// Options with price_delta 0 go on ONE row, joined by " · ", in the order of
// the dish page; options with a price get a row each, the price text read
// straight from price_delta (never computed).

type Options = LineDisplay['options']

const noodle: Options = [
  { name: 'เส้นเล็ก', priceDelta: 0, quantity: 1 },
  { name: 'คะน้า', priceDelta: 0, quantity: 1 },
  { name: 'ถั่วงอก', priceDelta: 0, quantity: 1 },
  { name: 'มะระ', priceDelta: 0, quantity: 1 },
  { name: 'น่อง', priceDelta: 15, quantity: 1 },
  { name: 'ไข่ต้ม', priceDelta: 10, quantity: 1 },
]

describe('lineDetails', () => {
  it('free options on one row, priced options one row each', () => {
    expect(lineDetails(noodle)).toEqual([
      { text: 'เส้นเล็ก · คะน้า · ถั่วงอก · มะระ', price: null },
      { text: 'น่อง', price: '+15' },
      { text: 'ไข่ต้ม', price: '+10' },
    ])
  })

  it('keeps the dish-page order of the free options even when priced ones come between', () => {
    expect(
      lineDetails([
        { name: 'พิเศษ', priceDelta: 10, quantity: 1 },
        { name: 'เส้นใหญ่', priceDelta: 0, quantity: 1 },
        { name: 'ไข่ดาว', priceDelta: 10, quantity: 1 },
        { name: 'คะน้า', priceDelta: 0, quantity: 1 },
      ]),
    ).toEqual([
      { text: 'เส้นใหญ่ · คะน้า', price: null },
      { text: 'พิเศษ', price: '+10' },
      { text: 'ไข่ดาว', price: '+10' },
    ])
  })

  it('more than one piece: "× n" and the price per piece as read ("/ชิ้น"), not multiplied', () => {
    expect(lineDetails([{ name: 'ไก่ตุ๋นเพิ่ม', priceDelta: 30, quantity: 2 }])).toEqual([
      { text: 'ไก่ตุ๋นเพิ่ม × 2', price: '+30/ชิ้น' },
    ])
  })

  it('only free options -> one row; only priced -> no free row; none -> nothing', () => {
    expect(lineDetails([{ name: 'แยกน้ำแข็ง', priceDelta: 0, quantity: 1 }])).toEqual([
      { text: 'แยกน้ำแข็ง', price: null },
    ])
    expect(lineDetails([{ name: 'น่อง', priceDelta: 15, quantity: 1 }])).toEqual([{ text: 'น่อง', price: '+15' }])
    expect(lineDetails([])).toEqual([])
  })

  it('a free option with more than one piece keeps its "× n"', () => {
    expect(
      lineDetails([
        { name: 'เส้นเล็ก', priceDelta: 0, quantity: 1 },
        { name: 'พริก', priceDelta: 0, quantity: 2 },
      ]),
    ).toEqual([{ text: 'เส้นเล็ก · พริก × 2', price: null }])
  })
})
