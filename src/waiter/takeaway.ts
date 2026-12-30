// T7.3 part 2: the takeaway pages of the waiter. Design: docs/design/waiter-ui.md
// section 10 (10.4 and 10.10 for the choices made while building).
// Pure functions:
//   * checkLabel: the name or queue number (Q1ก/Q2ก): spaces at both ends
//     trimmed, then 1-20 characters, one line, no control character (the
//     database checks the same in waiter_open_takeaway)
//   * takeawaySection: "ห่อกลับ · ว่าง n จาก m" on /waiter
//   * takeawayPaths: the order pages of a NEW takeaway, /waiter/takeaway/order
//     (no table id: the database picks the slot when the first order is sent)
//   * the draft in localStorage (per user, 3 hours): the cart and the request
//     id under TAKEAWAY_DRAFT_TABLE (0) with the existing cart / request
//     helpers, the name under its own key. 0 is a key part only: it is never
//     sent in an rpc and never in a URL (10.10 ข้อ 1)
//   * afterTakeawayBanner / takeawaySendMessage: the bar on the slot's table
//     page after a send, the messages under the cart

import type { OrderPaths } from '../customer/customer-context'
import {
  CART_TTL_MS,
  clearSavedCart,
  readSavedCart,
  scopePrefix,
  type StorageLike,
  type StorageScope,
} from '../customer/cart-storage'
import { clearPending } from '../customer/pending-request'
import { totalChanged } from '../customer/send-order'
import type { SendPhase } from '../customer/use-send-order'
import { waiterSendMessage, type AfterSend, type WaiterSendMessage } from './order'
import type { TablesDoc } from './tables'
import { WAITER_TEXT as T } from './texts'

export const LABEL_MAX = 20

/** The table id of the new-takeaway draft in localStorage keys. Never a real table (ids start at 1). */
export const TAKEAWAY_DRAFT_TABLE = 0

export const TAKEAWAY_ORDER_PATH = '/waiter/takeaway/order'

/** Characters, not UTF-16 units (char_length in the database). */
export function labelLength(s: string): number {
  return [...s].length
}

/** Spaces (U+0020) at both ends, as btrim(label, ' ') in the database. */
export function trimLabel(raw: string): string {
  return raw.replace(/^ +| +$/g, '')
}

/** A C0 control, DEL or a C1 control (new line, CR and tab included). */
function hasControl(s: string): boolean {
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true
  }
  return false
}

export type LabelCheck = { ok: true; label: string } | { ok: false; reason: 'empty' | 'invalid' }

export function checkLabel(raw: string): LabelCheck {
  const label = trimLabel(raw)
  if (label === '') return { ok: false, reason: 'empty' }
  if (labelLength(label) > LABEL_MAX || hasControl(label)) return { ok: false, reason: 'invalid' }
  return { ok: true, label }
}

export type TakeawaySection = { free: number; total: number }

/**
 * m = the takeaway slots in waiter_get_tables (active ones; an inactive slot
 * is listed only while it still has an open bill), n = those without an open
 * bill. null when there is no takeaway slot: the section is not shown.
 */
export function takeawaySection(doc: TablesDoc): TakeawaySection | null {
  const slots = doc.tables.filter((t) => t.kind === 'takeaway')
  if (slots.length === 0) return null
  return { free: slots.filter((t) => t.bill === null).length, total: slots.length }
}

export function takeawayPaths(): OrderPaths {
  const base = TAKEAWAY_ORDER_PATH
  return {
    menu: base,
    item: (itemId, editKey) => {
      const p = `${base}/item/${itemId}`
      return editKey ? `${p}?edit=${encodeURIComponent(editKey)}` : p
    },
    cart: `${base}/cart`,
    afterSend: `${base}/sent`,
    bill: null,
  }
}

// ---------------------------------------------------------------------------
// The draft (10.4)
// ---------------------------------------------------------------------------

const VERSION = 1

export function takeawayLabelKey(scope: StorageScope): string {
  return scopePrefix(scope, 'takeaway-label', 'takeaway-label')
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

/** The draft's name, or null (none / expired / unreadable / not a valid name). */
export function readTakeawayLabel(storage: StorageLike | null, now: number, scope: StorageScope): string | null {
  if (!storage) return null
  try {
    const key = takeawayLabelKey(scope)
    const raw = storage.getItem(key)
    if (raw === null) return null
    let saved: unknown = null
    try {
      saved = JSON.parse(raw)
    } catch {
      // not JSON: removed below
    }
    if (
      isObject(saved) &&
      saved.v === VERSION &&
      typeof saved.savedAt === 'number' &&
      Number.isSafeInteger(saved.savedAt) &&
      saved.savedAt <= now &&
      now - saved.savedAt < CART_TTL_MS &&
      typeof saved.label === 'string'
    ) {
      const check = checkLabel(saved.label)
      if (check.ok && check.label === saved.label) return check.label
    }
    storage.removeItem(key)
    return null
  } catch {
    return null
  }
}

export function saveTakeawayLabel(storage: StorageLike | null, label: string, now: number, scope: StorageScope): void {
  if (!storage) return
  try {
    storage.setItem(takeawayLabelKey(scope), JSON.stringify({ v: VERSION, savedAt: now, label }))
  } catch {
    // Full or blocked: the name stays in memory for this visit.
  }
}

export function clearTakeawayLabel(storage: StorageLike | null, scope: StorageScope): void {
  if (!storage) return
  try {
    storage.removeItem(takeawayLabelKey(scope))
  } catch {
    // nothing to do
  }
}

/** "ทิ้งร่างแล้วเริ่มใหม่": the name, the draft cart and its pending request id. */
export function clearTakeawayDraft(storage: StorageLike | null, scope: StorageScope): void {
  clearTakeawayLabel(storage, scope)
  clearSavedCart(storage, TAKEAWAY_DRAFT_TABLE, scope)
  clearPending(storage, TAKEAWAY_DRAFT_TABLE, scope)
}

/**
 * Saves a (checked) name. A name different from the saved one clears the
 * pending request id, so the next send is a new request (10.10 ข้อ 3).
 */
export function changeTakeawayLabel(storage: StorageLike | null, label: string, now: number, scope: StorageScope): void {
  if (readTakeawayLabel(storage, now, scope) !== label) clearPending(storage, TAKEAWAY_DRAFT_TABLE, scope)
  saveTakeawayLabel(storage, label, now, scope)
}

/** How many dishes the draft cart holds (a count, not money). */
export function draftDishCount(storage: StorageLike | null, now: number, scope: StorageScope): number {
  return readSavedCart(storage, TAKEAWAY_DRAFT_TABLE, now, scope).reduce((n, l) => n + l.quantity, 0)
}

// ---------------------------------------------------------------------------
// After a send (10.5)
// ---------------------------------------------------------------------------

export function afterTakeawayBanner(s: {
  orderId: number
  tableName: string
  label: string
  dishes: number
  orderTotal: number
  shownTotal: number | null
}): AfterSend {
  return {
    orderId: s.orderId,
    success: T.takeawayOpened(s.tableName, s.label, s.dishes),
    reopened: false,
    priceNote: totalChanged(s.shownTotal, s.orderTotal) ? T.priceAdjusted(s.orderTotal) : null,
  }
}

export type TakeawaySendMessage = WaiterSendMessage & { editLabel: boolean }

/** The message under the new-takeaway cart for the last press; null = none. */
export function takeawaySendMessage(phase: SendPhase): TakeawaySendMessage | null {
  if (phase.kind === 'refused' && phase.code === 'takeaway_full') {
    return { title: T.takeawayFull, text: null, backToTables: true, editLabel: false }
  }
  if (phase.kind === 'refused' && phase.code === 'invalid_customer_label') {
    return { title: T.labelInvalid, text: null, backToTables: false, editLabel: true }
  }
  const m = waiterSendMessage(phase)
  return m ? { ...m, editLabel: false } : null
}
