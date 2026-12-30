import { describe, expect, it } from 'vitest'
import type { TransferPreview } from '../waiter/transfer'
import { transferReducer, transferStart } from '../waiter/transfer'
import { FAKE_RECIPIENTS, previewEvent, recipientFits } from './recipient'

// Demo P3, the first two guards: no QR for a number that does not belong to
// the mode. The refused preview never reaches the sheet's state, so no page
// can show or draw it.

const FAKE = ['0000000000', '1234567890123', '0123456789012']
// made here, so no number that is not on the fake list is written in the file
const OTHER = ['0' + '1'.repeat(9), '1'.repeat(13), '0'.repeat(9), '']

const preview = (value: string): TransferPreview => ({ amountDue: 205, recipient: { kind: 'mobile', value } })

describe('recipientFits', () => {
  it('the fake numbers are the three agreed ones', () => {
    expect([...FAKE_RECIPIENTS].sort()).toEqual([...FAKE].sort())
  })
  it.each(FAKE)('fake number %s: demo yes, real no, local yes', (n) => {
    expect([recipientFits('demo', n), recipientFits('real', n), recipientFits('local', n)]).toEqual([true, false, true])
  })
  it.each(OTHER.map((n, i) => [i, n] as const))('other number %#: demo no, real yes, local yes', (_i, n) => {
    expect([recipientFits('demo', n), recipientFits('real', n), recipientFits('local', n)]).toEqual([false, true, true])
  })
})

describe('previewEvent', () => {
  const blocked = { phase: 'blocked', reason: 'not_configured' }

  it('a number that fits goes on to the QR', () => {
    const p = preview(FAKE[0])
    expect(transferReducer(transferStart(), previewEvent('demo', p))).toMatchObject({ phase: 'qr', preview: p })
    const other = preview(OTHER[0])
    expect(transferReducer(transferStart(), previewEvent('real', other))).toMatchObject({ phase: 'qr', preview: other })
  })

  it.each([
    ['demo with a number that is not fake', 'demo', OTHER[0]],
    ['real with a fake number', 'real', FAKE[0]],
  ] as const)('%s: blocked, and the number is not in the event or the state', (_label, mode, n) => {
    const event = previewEvent(mode, preview(n))
    const state = transferReducer(transferStart(), event)
    expect(state).toEqual(blocked)
    expect(JSON.stringify([event, state])).not.toContain(n)
  })

  it('the same for the new QR after the total changed', () => {
    const changed = { phase: 'changed', shown: 180, next: null, nextFailed: false } as const
    expect(transferReducer(changed, previewEvent('demo', preview(OTHER[0])))).toEqual(blocked)
  })

  it('an answer that cannot be read is a failed load, as before', () => {
    expect(previewEvent('demo', null)).toEqual({ type: 'preview_error', problem: 'failed' })
  })
})
