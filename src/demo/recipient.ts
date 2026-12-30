// The guard in front of the PromptPay QR: a demo never draws a number that
// could be somebody's, the real shop never draws a fake one. This is a guard
// in the page, not a permission: the number is still the database's
// (shop_settings). Loaded with the transfer sheet only.

import type { TransferEvent, TransferPreview } from '../waiter/transfer'
import type { AppMode } from './mode'

/** The agreed fake numbers (the same three as tests/unit/fake-numbers.test.ts). */
export const FAKE_RECIPIENTS: readonly string[] = ['0000000000', '1234567890123', '0123456789012']

export function recipientFits(mode: AppMode, value: string): boolean {
  if (mode === 'local') return true
  return FAKE_RECIPIENTS.includes(value) === (mode === 'demo')
}

/**
 * What the transfer sheet is told about a preview (null = unreadable). A
 * number that does not fit counts as "not set": it goes no further than here.
 */
export function previewEvent(mode: AppMode, preview: TransferPreview | null): TransferEvent {
  if (!preview) return { type: 'preview_error', problem: 'failed' }
  if (!recipientFits(mode, preview.recipient.value)) return { type: 'preview_error', problem: 'not_configured' }
  return { type: 'preview_ok', preview }
}
