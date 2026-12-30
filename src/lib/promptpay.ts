// T3.8: PromptPay QR payload (Thai QR Payment, tag 29 credit transfer).
//
// Turns an amount and a recipient into the text that goes inside the QR
// image. It only formats text: the amount must already come from the
// database (amount_due), and this module adds, subtracts or rounds nothing.
// A pure function: no env, no network. The recipient is passed in; the shop's
// real number never lives in this file (T7.6 reads it from shop_settings).
//
// Layout (Bank of Thailand, Standardized Thai QR Code guideline, 2019, on top
// of EMV QRCPS Merchant-Presented Mode), in this order:
//   00 "01"                payload format indicator
//   01 "12"                dynamic (an amount is always present)
//   29 { 00 AID A000000677010111, 01 mobile 0066 + 9 digits | 02 13-digit ID }
//   58 "TH"   53 "764"   54 "{n}.00"
//   63 CRC-16/CCITT-FALSE over everything before it, including "6304"
// The tag order matches the published vectors of dtinth/promptpay-qr and
// kittinan/php-promptpay-qr (see promptpay.test.ts).

export type PromptPayRecipient =
  | { kind: 'mobile'; value: string } // 10 digits starting with 0, digits only
  | { kind: 'nationalId'; value: string } // 13 digits (citizen, juristic or tax ID)

export type PromptPayResult =
  | { ok: true; payload: string }
  | { ok: false; error: 'invalid_amount' | 'invalid_recipient' }

const MAX_AMOUNT_BAHT = 99999
const PROMPTPAY_AID = 'A000000677010111'

function tlv(id: string, value: string): string {
  return `${id}${String(value.length).padStart(2, '0')}${value}`
}

// Sub-tag of tag 29, or null when the recipient is malformed. No cleaning:
// dashes, spaces or +66 are rejected, not removed.
function proxyField(recipient: unknown): string | null {
  if (typeof recipient !== 'object' || recipient === null) return null
  const { kind, value } = recipient as { kind?: unknown; value?: unknown }
  if (typeof value !== 'string') return null
  if (kind === 'mobile' && /^0\d{9}$/.test(value)) return tlv('01', `0066${value.slice(1)}`)
  if (kind === 'nationalId' && /^\d{13}$/.test(value)) return tlv('02', value)
  return null
}

// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflection, no final
// XOR) as four upper-case hex characters. Exported for the tests.
export function crc16CcittFalse(text: string): string {
  let crc = 0xffff
  for (let i = 0; i < text.length; i++) {
    crc ^= text.charCodeAt(i) << 8
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0')
}

export function promptPayPayload(recipient: PromptPayRecipient, amountBaht: number): PromptPayResult {
  // Whole baht 1..99999 only. A fraction, zero, a negative, NaN, a string or
  // anything over the cap is refused, never rounded.
  if (
    typeof amountBaht !== 'number' ||
    !Number.isInteger(amountBaht) ||
    amountBaht < 1 ||
    amountBaht > MAX_AMOUNT_BAHT
  ) {
    return { ok: false, error: 'invalid_amount' }
  }
  const proxy = proxyField(recipient)
  if (proxy === null) return { ok: false, error: 'invalid_recipient' }

  const body =
    tlv('00', '01') +
    tlv('01', '12') +
    tlv('29', tlv('00', PROMPTPAY_AID) + proxy) +
    tlv('58', 'TH') +
    tlv('53', '764') +
    tlv('54', `${amountBaht}.00`) +
    '6304'
  return { ok: true, payload: body + crc16CcittFalse(body) }
}
