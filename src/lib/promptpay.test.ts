import { describe, expect, it } from 'vitest'
import { crc16CcittFalse, promptPayPayload, type PromptPayRecipient } from './promptpay'
import ownSource from './promptpay.test.ts?raw'

// T3.7: PromptPay QR payload (red first, T3.8 makes it green).
//
// Every expected value below comes from an outside source. None is computed
// by our own code. Sources, fetched or generated 29 Nov 2026:
//
// - CRC check value "123456789" -> 29B1: RevEng CRC catalogue, entry
//   CRC-16/IBM-3740 (alias CRC-16/CCITT-FALSE): width=16 poly=0x1021
//   init=0xffff refin=false refout=false xorout=0x0000 check=0x29b1
//   https://reveng.sourceforge.io/crc-catalogue/16.htm
// - CRC of the string before "6304" -> 8956, and the full payload for
//   1234567890123 with 420 baht (CRC BF7B): kittinan/php-promptpay-qr test file
//   https://raw.githubusercontent.com/kittinan/php-promptpay-qr/master/tests/PromptPayTest.php
// - The static payload for 0123456789012 (CRC 0CBD, used for the leading
//   zero): dtinth/promptpay-qr test file
//   https://raw.githubusercontent.com/dtinth/promptpay-qr/master/index.test.js
// - The full payloads for 1 / 25 / 205 / 1000 / 99999 baht (VECTORS): made
//   on 29 Nov 2026 with dtinth/promptpay-qr 0.5.0 (npm, MIT), installed in a
//   temporary folder outside this project (not a dependency). Each was checked
//   with promptparse 1.7.1 (npm, MIT, Maythiwat Chomchuen, an independent
//   implementation): its strict parser accepts the CRC and reads the same
//   value for tags 00, 01, 29/00, 29/01, 29/02, 53, 54 and 58, in all 12
//   cases (these 10 plus 420 baht for both recipients). promptparse itself
//   puts tag 53 before 58, so its own strings are NOT the same character for
//   character. The tag order used here (00, 01, 29, 58, 53, 54, 63) matches
//   the published vectors of dtinth and kittinan. It is confirmed for good
//   only by the real bank-app scan in T3.8, done by the project owner.
// - Tag 29 layout (sub-tag 00 AID A000000677010111, 01 mobile 0066 + 9
//   digits = 13, 02 national ID / tax ID 13 digits), tag 53 "764", tag 58
//   "TH": Bank of Thailand, Policy Guideline "Standardized Thai QR Code for
//   Payment Transactions", 17 April 2019, section 2.3
//   https://www.bot.or.th/content/dam/bot/fipcs/documents/FPG/2562/EngPDF/25620084.pdf
//
// Made-up recipients only. A real PromptPay number never goes in this file;
// the last test checks that every long digit run here is one of these.
const DUMMY_MOBILE = '0000000000'
const DUMMY_NATIONAL_ID = '1234567890123'
const DUMMY_TAX_ID = '0123456789012'
const DUMMY_RECIPIENTS = [DUMMY_MOBILE, DUMMY_NATIONAL_ID, DUMMY_TAX_ID]

const mobile: PromptPayRecipient = { kind: 'mobile', value: DUMMY_MOBILE }
const nationalId: PromptPayRecipient = { kind: 'nationalId', value: DUMMY_NATIONAL_ID }

// dtinth/promptpay-qr 0.5.0, checked with promptparse 1.7.1 (see above).
const VECTORS: { recipient: PromptPayRecipient; amount: number; tag54: string; payload: string }[] = [
  { recipient: mobile, amount: 1, tag54: '54041.00',
    payload: '00020101021229370016A000000677010111011300660000000005802TH530376454041.0063046314' },
  { recipient: mobile, amount: 25, tag54: '540525.00',
    payload: '00020101021229370016A000000677010111011300660000000005802TH5303764540525.00630476AF' },
  { recipient: mobile, amount: 205, tag54: '5406205.00',
    payload: '00020101021229370016A000000677010111011300660000000005802TH53037645406205.006304C20C' },
  { recipient: mobile, amount: 1000, tag54: '54071000.00',
    payload: '00020101021229370016A000000677010111011300660000000005802TH530376454071000.006304CD98' },
  { recipient: mobile, amount: 99999, tag54: '540899999.00',
    payload: '00020101021229370016A000000677010111011300660000000005802TH5303764540899999.006304BAD2' },
  { recipient: nationalId, amount: 1, tag54: '54041.00',
    payload: '00020101021229370016A000000677010111021312345678901235802TH530376454041.006304304C' },
  { recipient: nationalId, amount: 25, tag54: '540525.00',
    payload: '00020101021229370016A000000677010111021312345678901235802TH5303764540525.0063044439' },
  { recipient: nationalId, amount: 205, tag54: '5406205.00',
    payload: '00020101021229370016A000000677010111021312345678901235802TH53037645406205.006304421D' },
  { recipient: nationalId, amount: 1000, tag54: '54071000.00',
    payload: '00020101021229370016A000000677010111021312345678901235802TH530376454071000.0063044D10' },
  { recipient: nationalId, amount: 99999, tag54: '540899999.00',
    payload: '00020101021229370016A000000677010111021312345678901235802TH5303764540899999.006304A35A' },
]

// kittinan/php-promptpay-qr: generatePayload('1234567890123', '420').
const KITTINAN_420 =
  '00020101021229370016A000000677010111021312345678901235802TH53037645406420.006304BF7B'
// kittinan/php-promptpay-qr: crc16(...) -> '8956'.
const KITTINAN_CRC_INPUT =
  '00020101021129370016A000000677010111011300660000000005802TH53037646304'
// dtinth/promptpay-qr: tax ID 0123456789012, no amount -> CRC 0CBD.
const DTINTH_TAX_ID_STATIC =
  '00020101021129370016A000000677010111021301234567890125802TH530376463040CBD'

type Field = { id: string; length: string; value: string }

// Splits a payload into its fields (two-digit id, two-digit length, value).
// This only reads the structure; it computes no expected value.
function fields(payload: string): Field[] {
  const out: Field[] = []
  let i = 0
  while (i < payload.length) {
    const id = payload.slice(i, i + 2)
    const length = payload.slice(i + 2, i + 4)
    const value = payload.slice(i + 4, i + 4 + Number(length))
    out.push({ id, length, value })
    i += 4 + Number(length)
  }
  return out
}

function field(payload: string, id: string): Field {
  const found = fields(payload).find((f) => f.id === id)
  if (!found) throw new Error(`no field ${id}`)
  return found
}

function okPayload(recipient: PromptPayRecipient, amount: number): string {
  const result = promptPayPayload(recipient, amount)
  if (!result.ok) throw new Error(`expected ok, got ${result.error}`)
  return result.payload
}

describe('crc16CcittFalse', () => {
  it('gives 29B1 for "123456789" (RevEng check value)', () => {
    expect(crc16CcittFalse('123456789')).toBe('29B1')
  })

  it('gives 8956 for the kittinan test string (CRC covers "6304" too)', () => {
    expect(crc16CcittFalse(KITTINAN_CRC_INPUT)).toBe('8956')
  })

  it('pads to four characters with a leading zero (dtinth 0CBD)', () => {
    expect(crc16CcittFalse(DTINTH_TAX_ID_STATIC.slice(0, -4))).toBe('0CBD')
  })

  it('writes letters in upper case (kittinan BF7B)', () => {
    expect(crc16CcittFalse(KITTINAN_420.slice(0, -4))).toBe('BF7B')
  })
})

describe('promptPayPayload: reference vectors', () => {
  it('matches kittinan for national ID 1234567890123, 420 baht (BF7B)', () => {
    expect(promptPayPayload(nationalId, 420)).toEqual({ ok: true, payload: KITTINAN_420 })
  })

  it.each(VECTORS)('matches dtinth 0.5.0 for $recipient.kind, $amount baht', ({ recipient, amount, payload }) => {
    expect(promptPayPayload(recipient, amount)).toEqual({ ok: true, payload })
  })
})

describe('promptPayPayload: structure', () => {
  it.each(VECTORS)('tag 54 for $amount baht is $tag54', ({ recipient, amount, tag54 }) => {
    const f = field(okPayload(recipient, amount), '54')
    expect(`${f.id}${f.length}${f.value}`).toBe(tag54)
  })

  it.each(VECTORS)('every length matches its value ($recipient.kind, $amount baht)', ({ recipient, amount }) => {
    const payload = okPayload(recipient, amount)
    const all = fields(payload)
    for (const f of all) expect(f.value.length).toBe(Number(f.length))
    expect(all.map((f) => `${f.id}${f.length}${f.value}`).join('')).toBe(payload)
  })

  it.each([mobile, nationalId])('tag order is 00, 01, 29, 58, 53, 54, 63 ($kind)', (recipient) => {
    expect(fields(okPayload(recipient, 205)).map((f) => f.id)).toEqual(['00', '01', '29', '58', '53', '54', '63'])
  })

  it.each([mobile, nationalId])('00 = 01, 01 = 12 (has an amount), 53 = 764, 58 = TH ($kind)', (recipient) => {
    const payload = okPayload(recipient, 205)
    expect(field(payload, '00').value).toBe('01')
    expect(field(payload, '01').value).toBe('12')
    expect(field(payload, '53').value).toBe('764')
    expect(field(payload, '58').value).toBe('TH')
  })

  it('tag 29 for a mobile is 37 long: AID + 01 + 0066 and nine digits', () => {
    const f = field(okPayload(mobile, 205), '29')
    expect(f.length).toBe('37')
    expect(fields(f.value)).toEqual([
      { id: '00', length: '16', value: 'A000000677010111' },
      { id: '01', length: '13', value: '0066000000000' },
    ])
  })

  it('tag 29 for a 13-digit ID is 37 long: AID + 02 + the 13 digits', () => {
    const f = field(okPayload(nationalId, 205), '29')
    expect(f.length).toBe('37')
    expect(fields(f.value)).toEqual([
      { id: '00', length: '16', value: 'A000000677010111' },
      { id: '02', length: '13', value: DUMMY_NATIONAL_ID },
    ])
  })

  it('accepts a 13-digit ID that starts with 0 and keeps it as is', () => {
    const f = field(okPayload({ kind: 'nationalId', value: DUMMY_TAX_ID }, 205), '29')
    expect(fields(f.value)[1]).toEqual({ id: '02', length: '13', value: DUMMY_TAX_ID })
  })

  it.each(VECTORS)('CRC is last: "6304" and four upper-case hex characters ($recipient.kind, $amount baht)', ({ recipient, amount }) => {
    const payload = okPayload(recipient, amount)
    expect(payload).toMatch(/6304[0-9A-F]{4}$/)
    const all = fields(payload)
    expect(all[all.length - 1].id).toBe('63')
    expect(all[all.length - 1].length).toBe('04')
    expect(all.filter((f) => f.id === '63')).toHaveLength(1)
  })
})

describe('promptPayPayload: rejects bad input (no rounding)', () => {
  const badAmounts: [string, unknown][] = [
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['100.5', 100.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ["the string '25'", '25'],
    ['100000 (over 99999)', 100000],
    ['null', null],
    ['undefined', undefined],
  ]

  it.each(badAmounts)('amount %s -> invalid_amount', (_label, amount) => {
    expect(promptPayPayload(mobile, amount as number)).toEqual({ ok: false, error: 'invalid_amount' })
    expect(promptPayPayload(nationalId, amount as number)).toEqual({ ok: false, error: 'invalid_amount' })
  })

  const m = DUMMY_MOBILE
  const n = DUMMY_NATIONAL_ID
  const badRecipients: [string, unknown][] = [
    ['mobile with 9 digits', { kind: 'mobile', value: m.slice(1) }],
    ['mobile with 11 digits', { kind: 'mobile', value: `${m}0` }],
    ['mobile with 12 digits', { kind: 'mobile', value: n.slice(0, 12) }],
    ['mobile with 13 digits', { kind: 'mobile', value: n }],
    ['mobile with dashes', { kind: 'mobile', value: `${m.slice(0, 3)}-${m.slice(3, 6)}-${m.slice(6)}` }],
    ['mobile with spaces', { kind: 'mobile', value: `${m.slice(0, 3)} ${m.slice(3, 6)} ${m.slice(6)}` }],
    ['mobile with a space at the end', { kind: 'mobile', value: `${m} ` }],
    ['mobile not starting with 0', { kind: 'mobile', value: n.slice(0, 10) }],
    ['mobile with a letter', { kind: 'mobile', value: `${m.slice(0, 9)}a` }],
    ['mobile with +66', { kind: 'mobile', value: `+66${m.slice(1)}` }],
    ['mobile as a number', { kind: 'mobile', value: Number(n.slice(0, 10)) }],
    ['ID with 9 digits', { kind: 'nationalId', value: n.slice(0, 9) }],
    ['ID with 10 digits', { kind: 'nationalId', value: m }],
    ['ID with 11 digits', { kind: 'nationalId', value: n.slice(0, 11) }],
    ['ID with 12 digits', { kind: 'nationalId', value: n.slice(0, 12) }],
    ['ID with 14 digits', { kind: 'nationalId', value: `${n}0` }],
    ['ID with dashes', { kind: 'nationalId', value: `${n.slice(0, 1)}-${n.slice(1, 5)}-${n.slice(5, 10)}-${n.slice(10, 12)}-${n.slice(12)}` }],
    ['ID with spaces', { kind: 'nationalId', value: `${n.slice(0, 1)} ${n.slice(1)}` }],
    ['ID with a letter', { kind: 'nationalId', value: `${n.slice(0, 12)}x` }],
    ['unknown kind', { kind: 'ewallet', value: n }],
    ['no kind', { value: m }],
    ['empty value', { kind: 'mobile', value: '' }],
    ['null', null],
  ]

  it.each(badRecipients)('%s -> invalid_recipient', (_label, recipient) => {
    expect(promptPayPayload(recipient as PromptPayRecipient, 205)).toEqual({ ok: false, error: 'invalid_recipient' })
  })
})

describe('this file holds made-up recipients only', () => {
  // A long digit run outside a payload literal must be one of the made-up
  // recipients, or the digits of the PromptPay AID (A000000677010111) and
  // the 0066 wire form of the made-up mobile.
  const ALLOWED_RUNS = [...DUMMY_RECIPIENTS, '000000677010111', '0066000000000']
  const PAYLOAD_LITERAL = /'000201[0-9A-Z.]*'/g

  it('every long digit run is a made-up value', () => {
    const rest = ownSource.replace(PAYLOAD_LITERAL, "''")
    const runs = rest.match(/\d{10,}/g) ?? []
    expect(runs.length).toBeGreaterThan(0)
    for (const run of runs) expect(ALLOWED_RUNS).toContain(run)
  })

  it('every payload literal pays a made-up recipient', () => {
    const literals = (ownSource.match(PAYLOAD_LITERAL) ?? []).map((s) => s.slice(1, -1))
    expect(literals.length).toBeGreaterThanOrEqual(VECTORS.length + 3)
    const wire = ['0066000000000', DUMMY_NATIONAL_ID, DUMMY_TAX_ID]
    for (const literal of literals) {
      const proxy = fields(field(literal, '29').value).find((f) => f.id !== '00')
      expect(wire).toContain(proxy?.value)
    }
  })
})
