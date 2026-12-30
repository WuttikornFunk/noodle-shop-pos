import { describe, expect, it } from 'vitest'
import type { CartLine } from '../customer/cart'
import { cartStorageKey, saveCart, staffScope, type StorageLike, type StorageScope } from '../customer/cart-storage'
import { pendingStorageKey, savePending } from '../customer/pending-request'
import type { SendPhase } from '../customer/use-send-order'
import { waiterSendMessage } from './order'
import {
  afterTakeawayBanner,
  changeTakeawayLabel,
  checkLabel,
  clearTakeawayDraft,
  clearTakeawayLabel,
  draftDishCount,
  LABEL_MAX,
  labelLength,
  readTakeawayLabel,
  saveTakeawayLabel,
  TAKEAWAY_DRAFT_TABLE,
  TAKEAWAY_ORDER_PATH,
  takeawayLabelKey,
  takeawayPaths,
  takeawaySection,
  takeawaySendMessage,
} from './takeaway'
import type { TablesDoc } from './tables'

// T7.3 part 2: the takeaway pages of the waiter (design: docs/design/waiter-ui.md
// section 10). Pure functions: the name check, the "ห่อกลับ" section of
// /waiter, the order paths, the draft in localStorage (table id 0 in keys
// only), the bar after a send and the messages under the cart.

const USER = '6f1c2a5e-8b3d-4c7a-9e21-0d4b5a6c7e8f'
const OTHER = '11111111-2222-4333-8444-555555555555'
const scope = staffScope(USER) as StorageScope
const otherScope = staffScope(OTHER) as StorageScope
const NOW = Date.parse('2026-11-27T12:00:00Z')
const HOUR = 60 * 60 * 1000

function memory(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  }
}

function line(quantity: number, key = 'l-1'): CartLine {
  return {
    key,
    item_id: 1,
    variant_id: 2,
    options: [],
    quantity,
    dining: 'takeaway',
    note: null,
    display: { itemName: 'ชาไทย', variantName: null, options: [] },
  }
}

describe('checkLabel (Q2ก: trimmed, 1-20 characters, one line)', () => {
  it('trims spaces at both ends and keeps the inside', () => {
    expect(checkLabel('  คุณเอ  ')).toEqual({ ok: true, label: 'คุณเอ' })
    expect(checkLabel('คิว 12')).toEqual({ ok: true, label: 'คิว 12' })
  })

  it('empty or spaces only -> empty', () => {
    expect(checkLabel('')).toEqual({ ok: false, reason: 'empty' })
    expect(checkLabel('     ')).toEqual({ ok: false, reason: 'empty' })
  })

  it('20 characters pass, 21 do not; counted after trimming', () => {
    expect(LABEL_MAX).toBe(20)
    expect(checkLabel('ก'.repeat(20))).toEqual({ ok: true, label: 'ก'.repeat(20) })
    expect(checkLabel('ก'.repeat(21))).toEqual({ ok: false, reason: 'invalid' })
    expect(checkLabel(`  ${'ก'.repeat(20)}  `)).toEqual({ ok: true, label: 'ก'.repeat(20) })
  })

  it('counts characters (code points), not UTF-16 units', () => {
    expect(labelLength('😀'.repeat(20))).toBe(20)
    expect(checkLabel('😀'.repeat(20)).ok).toBe(true)
  })

  it.each([
    ['a new line inside', 'คุณ\nเอ'],
    ['a new line at the end', 'คุณเอ\n'],
    ['a carriage return', 'คุณเอ\r'],
    ['a tab', '\tคุณเอ'],
    ['U+0001', 'คุณ\u0001เอ'],
    ['DEL', 'คุณ\u007fเอ'],
    ['a C1 control', 'คุณ\u0085เอ'],
  ])('%s -> invalid', (_l, raw) => {
    expect(checkLabel(raw)).toEqual({ ok: false, reason: 'invalid' })
  })
})

function tablesDoc(entries: { kind: 'dine_in' | 'takeaway'; open: boolean }[]): TablesDoc {
  return {
    serverNow: NOW,
    tables: entries.map((e, i) => ({
      tableId: i + 1,
      name: `t${i + 1}`,
      kind: e.kind,
      bill: e.open
        ? {
            billId: i + 10,
            customerLabel: e.kind === 'takeaway' ? 'คุณเอ' : null,
            openedAt: NOW,
            total: 25,
            activeDishes: 1,
            cancelledDishes: 0,
            orders: { pending: 1, cooking: 0, done: 0 },
            lastOrderedAt: NOW,
          }
        : null,
    })),
  }
}

describe('takeawaySection ("ห่อกลับ · ว่าง n จาก m")', () => {
  it('counts the takeaway slots and the free ones (dine-in tables do not count)', () => {
    const doc = tablesDoc([
      { kind: 'dine_in', open: false },
      { kind: 'takeaway', open: true },
      { kind: 'takeaway', open: false },
      { kind: 'takeaway', open: false },
    ])
    expect(takeawaySection(doc)).toEqual({ free: 2, total: 3 })
  })

  it('every slot taken -> free 0', () => {
    const doc = tablesDoc([
      { kind: 'takeaway', open: true },
      { kind: 'takeaway', open: true },
    ])
    expect(takeawaySection(doc)).toEqual({ free: 0, total: 2 })
  })

  it('no takeaway slot at all -> null (the section is not shown)', () => {
    expect(takeawaySection(tablesDoc([{ kind: 'dine_in', open: false }]))).toBeNull()
  })
})

describe('takeawayPaths (no table id: the slot is chosen when sending)', () => {
  it('are under /waiter/takeaway/order', () => {
    const p = takeawayPaths()
    expect(TAKEAWAY_ORDER_PATH).toBe('/waiter/takeaway/order')
    expect(p.menu).toBe('/waiter/takeaway/order')
    expect(p.item(5)).toBe('/waiter/takeaway/order/item/5')
    expect(p.item(5, 'l-1')).toBe('/waiter/takeaway/order/item/5?edit=l-1')
    expect(p.cart).toBe('/waiter/takeaway/order/cart')
    expect(p.afterSend).toBe('/waiter/takeaway/order/sent')
    expect(p.bill).toBeNull()
  })

  it('the draft table id 0 is never in a path (no /waiter/table/0)', () => {
    const p = takeawayPaths()
    for (const path of [p.menu, p.item(5), p.item(5, 'k'), p.cart, p.afterSend]) {
      expect(path).not.toMatch(/\/table\//)
      expect(path).not.toMatch(/\/0(\/|$|\?)/)
    }
  })
})

describe('the draft in localStorage (10.4: table id 0 in keys only, per user, 3 hours)', () => {
  it('the name key is per user, in the staff scope', () => {
    expect(TAKEAWAY_DRAFT_TABLE).toBe(0)
    expect(takeawayLabelKey(scope)).toBe(`noodle-shop.staff.v1.user.${USER}.takeaway-label`)
    expect(takeawayLabelKey(otherScope)).not.toBe(takeawayLabelKey(scope))
  })

  it('saves and reads back the name; another user does not see it', () => {
    const s = memory()
    saveTakeawayLabel(s, 'คุณเอ', NOW, scope)
    expect(readTakeawayLabel(s, NOW + 1000, scope)).toBe('คุณเอ')
    expect(readTakeawayLabel(s, NOW + 1000, otherScope)).toBeNull()
  })

  it('is forgotten after 3 hours (and the expired entry removed)', () => {
    const s = memory()
    saveTakeawayLabel(s, 'คุณเอ', NOW, scope)
    expect(readTakeawayLabel(s, NOW + 3 * HOUR - 1, scope)).toBe('คุณเอ')
    expect(readTakeawayLabel(s, NOW + 3 * HOUR, scope)).toBeNull()
    expect(s.data.has(takeawayLabelKey(scope))).toBe(false)
  })

  it('anything unreadable or not a valid name = none', () => {
    const s = memory()
    for (const raw of ['not json', '{"v":1,"savedAt":1,"label":""}', `{"v":1,"savedAt":${NOW},"label":"${'ก'.repeat(21)}"}`, `{"v":2,"savedAt":${NOW},"label":"คุณเอ"}`]) {
      s.setItem(takeawayLabelKey(scope), raw)
      expect(readTakeawayLabel(s, NOW, scope)).toBeNull()
    }
    expect(readTakeawayLabel(null, NOW, scope)).toBeNull()
  })

  it('the draft cart and request id use table id 0 under the same scope', () => {
    expect(cartStorageKey(TAKEAWAY_DRAFT_TABLE, scope)).toBe(`noodle-shop.staff.v1.user.${USER}.cart.table.0`)
    expect(pendingStorageKey(TAKEAWAY_DRAFT_TABLE, scope)).toBe(`noodle-shop.staff.v1.user.${USER}.order-request.table.0`)
  })

  it('draftDishCount sums the quantities of the draft cart', () => {
    const s = memory()
    expect(draftDishCount(s, NOW, scope)).toBe(0)
    saveCart(s, TAKEAWAY_DRAFT_TABLE, [line(2, 'a'), line(1, 'b')], NOW, scope)
    expect(draftDishCount(s, NOW, scope)).toBe(3)
    expect(draftDishCount(s, NOW, otherScope)).toBe(0)
  })

  it('clearTakeawayDraft removes the name, the cart and the request id (not other tables, not other users)', () => {
    const s = memory()
    saveTakeawayLabel(s, 'คุณเอ', NOW, scope)
    saveCart(s, TAKEAWAY_DRAFT_TABLE, [line(1)], NOW, scope)
    savePending(s, TAKEAWAY_DRAFT_TABLE, { requestId: USER, signature: 'x' }, NOW, scope)
    saveCart(s, 5, [line(1)], NOW, scope)
    saveTakeawayLabel(s, 'คุณบี', NOW, otherScope)
    clearTakeawayDraft(s, scope)
    expect([...s.data.keys()].sort()).toEqual([cartStorageKey(5, scope), takeawayLabelKey(otherScope)].sort())
  })

  it('clearTakeawayLabel removes the name only', () => {
    const s = memory()
    saveTakeawayLabel(s, 'คุณเอ', NOW, scope)
    saveCart(s, TAKEAWAY_DRAFT_TABLE, [line(1)], NOW, scope)
    clearTakeawayLabel(s, scope)
    expect([...s.data.keys()]).toEqual([cartStorageKey(TAKEAWAY_DRAFT_TABLE, scope)])
  })

  it('changeTakeawayLabel: a new name clears the pending request id (10.10 ข้อ 3), the same name keeps it', () => {
    const s = memory()
    saveTakeawayLabel(s, 'คุณเอ', NOW, scope)
    savePending(s, TAKEAWAY_DRAFT_TABLE, { requestId: USER, signature: 'x' }, NOW, scope)
    changeTakeawayLabel(s, 'คุณเอ', NOW, scope)
    expect(s.data.has(pendingStorageKey(TAKEAWAY_DRAFT_TABLE, scope))).toBe(true)
    changeTakeawayLabel(s, 'คุณบี', NOW, scope)
    expect(s.data.has(pendingStorageKey(TAKEAWAY_DRAFT_TABLE, scope))).toBe(false)
    expect(readTakeawayLabel(s, NOW, scope)).toBe('คุณบี')
  })
})

describe('afterTakeawayBanner (10.5: the bar on the slot\'s table page)', () => {
  it('"เปิด {slot} · {name} แล้ว ส่งเข้าครัว (n ชิ้น)", no reopened alert', () => {
    expect(
      afterTakeawayBanner({ orderId: 9, tableName: 'ห่อกลับ 2', label: 'คุณเอ', dishes: 3, orderTotal: 75, shownTotal: 75 }),
    ).toEqual({ orderId: 9, success: 'เปิด ห่อกลับ 2 · คุณเอ แล้ว ส่งเข้าครัว (3 ชิ้น)', reopened: false, priceNote: null })
  })

  it('a price change: the note of 9.5 (compared, never computed)', () => {
    expect(
      afterTakeawayBanner({ orderId: 9, tableName: 'ห่อกลับ 2', label: 'คุณเอ', dishes: 1, orderTotal: 30, shownTotal: 25 })
        .priceNote,
    ).toBe('ราคาปรับตามเมนูล่าสุด ยอดรอบนี้ 30 บาท')
  })
})

function phase(p: SendPhase): SendPhase {
  return p
}

describe('the messages under the cart', () => {
  it('takeaway_full -> "ห่อกลับเต็มทุกช่อง ยังเปิดใหม่ไม่ได้" + back to the tables', () => {
    expect(takeawaySendMessage(phase({ kind: 'refused', code: 'takeaway_full', lines: [] }))).toEqual({
      title: 'ห่อกลับเต็มทุกช่อง ยังเปิดใหม่ไม่ได้',
      text: null,
      backToTables: true,
      editLabel: false,
    })
  })

  it('invalid_customer_label -> "ชื่อหรือเลขคิวไม่ถูกต้อง" + edit the name', () => {
    expect(takeawaySendMessage(phase({ kind: 'refused', code: 'invalid_customer_label', lines: [] }))).toEqual({
      title: 'ชื่อหรือเลขคิวไม่ถูกต้อง',
      text: null,
      backToTables: false,
      editLabel: true,
    })
  })

  it('anything else: the waiter\'s messages of 9.5 (unsure is never "sent")', () => {
    for (const p of [
      phase({ kind: 'unsure', lines: [] }),
      phase({ kind: 'not_allowed', lines: [] }),
      phase({ kind: 'refused', code: 'item_unavailable', lines: [] }),
    ]) {
      expect(takeawaySendMessage(p)).toEqual({ ...waiterSendMessage(p), editLabel: false })
    }
    expect(takeawaySendMessage(phase({ kind: 'idle' }))).toBeNull()
  })

  it('"สั่งเพิ่ม" on a takeaway slot whose bill was closed: takeaway_needs_label (table_blocked)', () => {
    expect(waiterSendMessage(phase({ kind: 'table_blocked', code: 'takeaway_needs_label', lines: [] }))).toEqual({
      title: 'บิลห่อกลับนี้ปิดไปแล้ว ถ้าลูกค้าสั่งเพิ่ม ให้เปิดห่อกลับใหม่',
      text: null,
      backToTables: true,
    })
  })
})
