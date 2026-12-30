// T6.1: what the kitchen screen shows for its connection state. Pure.
//
// The board lives in memory only (never localStorage): a screen opened
// without a network has no old cards to show, it says it cannot connect.
// Once a board was loaded it stays on screen through a drop, marked stale
// under the "เชื่อมต่อหลุด" banner, until a load succeeds again with
// Realtime joined.

import type { Board } from './board'

export type Connection = {
  /** navigator.onLine and the online / offline events */
  online: boolean
  /** Realtime channel: joining for the first time, joined, or lost */
  channel: 'connecting' | 'live' | 'down'
  /** the latest kitchen_get_board request */
  lastFetch: 'none' | 'ok' | 'failed'
  board: Board | null
}

export type KitchenScreen = { kind: 'connecting' } | { kind: 'cannotConnect' } | { kind: 'board'; stale: boolean }

export function kitchenScreen(c: Connection): KitchenScreen {
  if (c.board === null) {
    return c.lastFetch === 'failed' || !c.online ? { kind: 'cannotConnect' } : { kind: 'connecting' }
  }
  return { kind: 'board', stale: !c.online || c.channel === 'down' || c.lastFetch === 'failed' }
}
