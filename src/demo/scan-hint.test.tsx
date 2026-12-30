import type { ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { promptPayPayload } from '../lib/promptpay'
import TransferSheet, { QrStep } from '../waiter/TransferSheet'
import { WAITER_TEXT } from '../waiter/texts'

// Demo P3b: under a QR that says "do not transfer", the demo does not ask to
// scan it; it says what to press instead. Elsewhere the text is as before.
// In the demo a warning stands in front of the QR, so its step is drawn alone.

vi.mock('../lib/supabase', () => ({ supabase: {} }))
vi.mock('../waiter/use-transfer', () => ({
  useTransfer: () => ({
    state: { phase: 'qr', preview: { amountDue: 205, recipient: { kind: 'mobile', value: '0000000000' } }, notice: null },
    payloadInvalid: () => {},
  }),
}))
afterEach(() => vi.unstubAllEnvs())

const DEMO_HINT = "ร้านตัวอย่าง: กด 'ได้รับเงินแล้ว' เพื่อดูขั้นต่อไป"

const preview = { amountDue: 205, recipient: { kind: 'mobile', value: '0000000000' } } as const
const qr = promptPayPayload(preview.recipient, preview.amountDue)
const step = (
  <QrStep payload={qr.ok ? qr.payload : ''} preview={preview} notice={null} offline={false} onClose={() => {}} onReceived={() => {}} />
)
const sheet = (
  <TransferSheet billId={1} title="โต๊ะ 1" offline={false} onClose={() => {}} onCash={() => {}} onPaid={() => {}} reload={() => {}} />
)

function hint(url: string, node: ReactNode): string | undefined {
  vi.stubEnv('VITE_SUPABASE_URL', url)
  const html = renderToString(node)
  return /<p class="wt-transfer-hint">(.*?)<\/p>/.exec(html)?.[1].replaceAll('&#x27;', "'")
}

describe('the hint under the QR', () => {
  it('demo: what to press, not "scan"', () => {
    expect(hint('https://demo.example', step)).toBe(DEMO_HINT)
  })
  it('elsewhere: as before', () => {
    expect(hint('http://localhost:54321', sheet)).toBe(WAITER_TEXT.transferScanHint)
  })
})
