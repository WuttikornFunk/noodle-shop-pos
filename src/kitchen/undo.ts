// T6.2: the "เสร็จ {โต๊ะ} · เลิกทำ" bar after "เสร็จ". One bar at a time:
// a newer "เสร็จ" replaces it, so only the latest can be undone. Undo is
// done -> cooking (rule 2ก), never back to pending.

import { KITCHEN_TEXT as T } from './texts'

export const UNDO_MS = 5_000

export type UndoBar = { orderId: number; tableName: string; until: number }

export function offerUndo(orderId: number, tableName: string, now: number): UndoBar {
  return { orderId, tableName, until: now + UNDO_MS }
}

export function activeUndo(bar: UndoBar | null, now: number): UndoBar | null {
  return bar !== null && now < bar.until ? bar : null
}

export function canUndo(bar: UndoBar | null, orderId: number, now: number): boolean {
  return activeUndo(bar, now)?.orderId === orderId
}

export function undoText(bar: UndoBar): string {
  return T.undoText(bar.tableName)
}
