// T6.2: the status buttons of the kitchen screen. Pure functions.
//
// Every press sends kitchen_set_status(order, from, to) with `from` = the
// status the card shows. The database refuses with kitchen_status_changed
// when another screen changed the order first, so a screen that has not
// caught up can never pull a finished order back (see the migration
// 20261122200000_kitchen_status.sql). Nothing is guessed in advance: the
// card moves only after the board is loaded again.

import type { KitchenStatus } from './board'
import { KITCHEN_TEXT as T } from './texts'

export type AnyKitchenStatus = KitchenStatus | 'done'
/** start: pending -> cooking; done: -> done; reopen: done -> cooking (undo and the done tab). */
export type StatusAction = 'start' | 'done' | 'reopen'
export type StatusButton = { action: StatusAction; label: string; primary: boolean }
export type Transition = { from: AnyKitchenStatus; to: AnyKitchenStatus }

export function buttonsFor(status: KitchenStatus): StatusButton[] {
  const done: StatusButton = { action: 'done', label: T.markDone, primary: true }
  return status === 'pending' ? [{ action: 'start', label: T.startCooking, primary: false }, done] : [done]
}

export function transitionFor(action: StatusAction, current: AnyKitchenStatus): Transition | null {
  if (action === 'start') return current === 'pending' ? { from: 'pending', to: 'cooking' } : null
  if (action === 'done') return current === 'done' ? null : { from: current, to: 'done' }
  // Rule 2ก: back one step only, never done -> pending.
  return current === 'done' ? { from: 'done', to: 'cooking' } : null
}

export type StatusOutcome = { kind: 'ok' } | { kind: 'changed' } | { kind: 'billCancelled' } | { kind: 'failed' }

type RpcResult = { data: unknown; error: { code?: string; message?: string } | null }

/** One rpc answer of kitchen_set_status -> what happened. */
export function classifyStatusResult(r: RpcResult, expected: { orderId: number; to: AnyKitchenStatus }): StatusOutcome {
  if (r.error) {
    if (r.error.code === 'P0001' && r.error.message === 'kitchen_status_changed') return { kind: 'changed' }
    if (r.error.code === 'P0001' && r.error.message === 'bill_cancelled') return { kind: 'billCancelled' }
    return { kind: 'failed' }
  }
  const d = r.data
  if (
    typeof d === 'object' &&
    d !== null &&
    !Array.isArray(d) &&
    Object.keys(d).length === 2 &&
    (d as Record<string, unknown>).order_id === expected.orderId &&
    (d as Record<string, unknown>).kitchen_status === expected.to
  ) {
    return { kind: 'ok' }
  }
  return { kind: 'failed' }
}

export function outcomeMessage(o: StatusOutcome): string | null {
  switch (o.kind) {
    case 'ok':
      return null
    case 'changed':
      return T.statusChanged
    case 'billCancelled':
      return T.statusBillCancelled
    case 'failed':
      return T.statusFailed
  }
}

/** Load the board again: after a change, or when the screen was behind. A failure keeps the card where it is. */
export function shouldReload(o: StatusOutcome): boolean {
  return o.kind !== 'failed'
}
