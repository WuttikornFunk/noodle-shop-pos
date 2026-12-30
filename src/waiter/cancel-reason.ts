// T7.1 (owner's 3ก, Q1): the cancel reason, one text in cancel_reason:
// "label" or "label: typed text". The screen trims the typed text and allows
// at most NOTE_MAX characters; the database refuses more than REASON_MAX
// (cancel_order_item / cancel_order, invalid_reason) and does not trim.
// The longest text built here is 117 characters (tested).
//
// Length: JS counts UTF-16 units, Postgres char_length counts characters.
// Thai is one unit per character; anything outside the BMP (an emoji)
// counts 2 here and 1 there, so the screen's limit is never looser.

import { WAITER_TEXT as T } from './texts'

export type ReasonChoice = 'changed_mind' | 'wrong_order' | 'out_of_stock' | 'other'

export const REASON_CHOICES: readonly { choice: ReasonChoice; label: string }[] = [
  { choice: 'changed_mind', label: T.reasonChangedMind },
  { choice: 'wrong_order', label: T.reasonWrongOrder },
  { choice: 'out_of_stock', label: T.reasonOutOfStock },
  { choice: 'other', label: T.reasonOther },
]

export const NOTE_MAX = 100
export const REASON_MAX = 120

export type ReasonResult = { ok: true; reason: string } | { ok: false; hint: 'choose' | 'type' | 'too_long' }

export function formatCancelReason(choice: ReasonChoice | null, note: string): ReasonResult {
  if (choice === null) return { ok: false, hint: 'choose' }
  const text = note.trim()
  if (text.length > NOTE_MAX) return { ok: false, hint: 'too_long' }
  if (choice === 'other' && text === '') return { ok: false, hint: 'type' }
  const label = REASON_CHOICES.find((c) => c.choice === choice)!.label
  return { ok: true, reason: text === '' ? label : `${label}: ${text}` }
}

export function noteLabel(choice: ReasonChoice | null): string {
  return choice === 'other' ? T.noteRequired : T.noteOptional
}
