import { describe, expect, it } from 'vitest'
import type { OrderLine } from '../customer/cart'
import {
  afterSendBanner,
  dishCount,
  freeTables,
  orderPath,
  parseAfterSend,
  parseTableId,
  tablePath,
  waiterOrderPaths,
  waiterSendMessage,
} from './order'
import type { TablesDoc, WaiterTable } from './tables'

// T7.2 part 3: the waiter orders for a table. Design: docs/design/waiter-ui.md
// section 9. Pure functions of the order pages, the "โต๊ะว่าง" section and
// the bars after a send.

const LINES: OrderLine[] = [{ item_id: 1, variant_id: 2, options: [], quantity: 1, dining: 'dine_in', note: null }]

describe('parseTableId (same rule as the table page)', () => {
  it.each([
    ['5', 5],
    ['123456789012345', 123456789012345],
  ])('%s -> %d', (raw, id) => {
    expect(parseTableId(raw)).toBe(id)
  })

  it.each([undefined, '', 'abc', '0', '-1', '1.5', '05', '99999999999999999999', ' 5'])('%j -> null', (raw) => {
    expect(parseTableId(raw)).toBeNull()
  })
})

describe('paths (9.1)', () => {
  it('table page and order page', () => {
    expect(tablePath(3)).toBe('/waiter/table/3')
    expect(orderPath(3)).toBe('/waiter/table/3/order')
  })

  it('the paths the shared menu / dish / cart pages use', () => {
    const p = waiterOrderPaths(3)
    expect(p.menu).toBe('/waiter/table/3/order')
    expect(p.item(10)).toBe('/waiter/table/3/order/item/10')
    expect(p.item(10, 'k 1')).toBe('/waiter/table/3/order/item/10?edit=k%201')
    expect(p.cart).toBe('/waiter/table/3/order/cart')
    expect(p.afterSend).toBe('/waiter/table/3/order/sent')
    // no "ดูบิล" of the customer on the waiter's menu (9.3)
    expect(p.bill).toBeNull()
  })
})

function table(tableId: number, name: string, kind: 'dine_in' | 'takeaway', open: boolean): WaiterTable {
  return {
    tableId,
    name,
    kind,
    bill: open
      ? {
          billId: tableId * 10,
          openedAt: 0,
          total: 50,
          activeDishes: 1,
          cancelledDishes: 0,
          orders: { pending: 1, cooking: 0, done: 0 },
          lastOrderedAt: 0,
        }
      : null,
  }
}

describe('freeTables: the "โต๊ะว่าง" section (Q3ก, Q4ก)', () => {
  it('dine-in tables without an open bill, in the order of the answer', () => {
    const doc: TablesDoc = {
      serverNow: 0,
      tables: [
        table(1, 'โต๊ะ 1', 'dine_in', true),
        table(4, 'โต๊ะ 4', 'dine_in', false),
        table(2, 'โต๊ะ 2', 'dine_in', false),
        table(7, 'ห่อกลับ 1', 'takeaway', false),
        table(8, 'ห่อกลับ 2', 'takeaway', true),
      ],
    }
    expect(freeTables(doc)).toEqual([
      { tableId: 4, name: 'โต๊ะ 4' },
      { tableId: 2, name: 'โต๊ะ 2' },
    ])
  })

  it('none -> [] (the section is not shown)', () => {
    expect(freeTables({ serverNow: 0, tables: [table(1, 'โต๊ะ 1', 'dine_in', true)] })).toEqual([])
    expect(freeTables({ serverNow: 0, tables: [] })).toEqual([])
  })
})

describe('dishCount (a count, not money)', () => {
  it('adds the quantities of the answer rows', () => {
    expect(dishCount([{ quantity: 2 }, { quantity: 1 }, { quantity: 3 }])).toBe(6)
    expect(dishCount([])).toBe(0)
  })
})

describe('afterSendBanner (9.5, Q7ก)', () => {
  const base = { orderId: 42, dishes: 3, orderTotal: 145, shownTotal: 145 }

  it('a plain send into the open bill', () => {
    expect(afterSendBanner({ ...base, billOpened: false, hadOpenBill: true })).toEqual({
      orderId: 42,
      success: 'ส่งเข้าครัวแล้ว (3 ชิ้น)',
      reopened: false,
      priceNote: null,
    })
  })

  it('came from "สั่งเพิ่ม" (an open bill when the page loaded) but the answer opened a bill -> the orange alert', () => {
    expect(afterSendBanner({ ...base, billOpened: true, hadOpenBill: true })).toEqual({
      orderId: 42,
      success: 'ส่งเข้าครัวแล้ว (3 ชิ้น)',
      reopened: true,
      priceNote: null,
    })
  })

  it('from a free table (no open bill when the page loaded): " · เปิดบิลใหม่", no orange alert', () => {
    expect(afterSendBanner({ ...base, billOpened: true, hadOpenBill: false })).toEqual({
      orderId: 42,
      success: 'ส่งเข้าครัวแล้ว (3 ชิ้น) · เปิดบิลใหม่',
      reopened: false,
      priceNote: null,
    })
  })

  it('no open bill when loaded and none opened (a replay): no suffix', () => {
    expect(afterSendBanner({ ...base, billOpened: false, hadOpenBill: false }).success).toBe('ส่งเข้าครัวแล้ว (3 ชิ้น)')
  })

  it('order_total differs from the total the cart showed -> "ราคาปรับ…" with the answer\'s total', () => {
    expect(afterSendBanner({ ...base, billOpened: false, hadOpenBill: true, orderTotal: 155 }).priceNote).toBe(
      'ราคาปรับตามเมนูล่าสุด ยอดรอบนี้ 155 บาท',
    )
  })

  it('the cart showed no total -> nothing to compare, no note', () => {
    expect(afterSendBanner({ ...base, billOpened: false, hadOpenBill: true, shownTotal: null }).priceNote).toBeNull()
  })
})

describe('parseAfterSend (location.state of the table page)', () => {
  const ok = { waiterSent: { orderId: 42, success: 'ส่งเข้าครัวแล้ว (3 ชิ้น)', reopened: true, priceNote: null } }

  it('reads what the order page left', () => {
    expect(parseAfterSend(ok)).toEqual(ok.waiterSent)
    expect(parseAfterSend({ waiterSent: { ...ok.waiterSent, priceNote: 'x' } })?.priceNote).toBe('x')
  })

  it.each([
    null,
    undefined,
    'x',
    { from: 'menu' },
    { waiterSent: null },
    { waiterSent: { ...ok.waiterSent, orderId: 0 } },
    { waiterSent: { ...ok.waiterSent, success: '' } },
    { waiterSent: { ...ok.waiterSent, reopened: 'yes' } },
    { waiterSent: { ...ok.waiterSent, priceNote: 5 } },
  ])('anything else (%j) -> null', (state) => {
    expect(parseAfterSend(state)).toBeNull()
  })
})

describe('waiterSendMessage: the message under the cart (9.5)', () => {
  it('idle / sending -> none', () => {
    expect(waiterSendMessage({ kind: 'idle' })).toBeNull()
    expect(waiterSendMessage({ kind: 'sending' })).toBeNull()
  })

  it('refused: "ส่งไม่สำเร็จ" + the customer\'s refusedText', () => {
    expect(waiterSendMessage({ kind: 'refused', code: 'item_unavailable', lines: LINES })).toEqual({
      title: 'ส่งไม่สำเร็จ',
      text: 'มีรายการที่หมดแล้ว',
      backToTables: false,
    })
  })

  it('table_inactive / table_not_found, with the link back to all tables', () => {
    expect(waiterSendMessage({ kind: 'table_blocked', code: 'table_inactive', lines: LINES })).toEqual({
      title: 'โต๊ะนี้ปิดใช้งานแล้ว สั่งไม่ได้',
      text: null,
      backToTables: true,
    })
    expect(waiterSendMessage({ kind: 'table_blocked', code: 'table_not_found', lines: LINES })).toEqual({
      title: 'ไม่พบโต๊ะนี้',
      text: null,
      backToTables: true,
    })
  })

  it('staff_not_allowed', () => {
    expect(waiterSendMessage({ kind: 'not_allowed', lines: LINES })).toEqual({
      title: 'บัญชีนี้สั่งอาหารไม่ได้',
      text: null,
      backToTables: false,
    })
  })

  it('unsure: never says it was sent', () => {
    const m = waiterSendMessage({ kind: 'unsure', lines: LINES })
    expect(m).toEqual({
      title: 'ไม่แน่ใจว่าส่งถึงครัวหรือยัง',
      text: 'กด "ส่งอีกครั้ง" ได้ ระบบจะไม่สั่งซ้ำ ถ้าแก้ตะกร้าก่อนส่ง อาจได้ออเดอร์ซ้ำ',
      backToTables: false,
    })
    expect(JSON.stringify(m)).not.toMatch(/ส่งเข้าครัวแล้ว/)
  })
})
