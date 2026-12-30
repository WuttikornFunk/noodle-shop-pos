// T8.1: the customer's receipt (rpc customer_get_receipt), read only.
//
// Money rule D3: every figure shown is the answer's (line_total per dish,
// total). Nothing here adds, subtracts or multiplies money; the view only
// picks words and formats the time.
//
// The answer is parsed strictly, with the EXACT key set at every level: a
// missing, extra or mistyped key is "failed", never shown half way. Every
// token that does not work is {receipt: null} ("not found"), the same for all
// reasons. The token itself is never kept or logged here.

export const SINGLE_PRICE_VARIANT = 'ราคาเดียว'

/** 32 lower-case hex characters (128 random bits), checked before any request. */
export function isReceiptToken(token: string | undefined): token is string {
  return typeof token === 'string' && /^[0-9a-f]{32}$/.test(token)
}

export type ReceiptItem = {
  itemName: string
  variantName: string
  options: string[]
  quantity: number
  lineTotal: number
}
export type Receipt = { paidAt: string; method: 'cash' | 'transfer'; total: number; items: ReceiptItem[] }
/** receipt: null = no working receipt for this token (any reason). */
export type ReceiptAnswer = { receipt: Receipt | null }

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}
function hasExactKeys(x: Record<string, unknown>, keys: string[]): boolean {
  const own = Object.keys(x)
  return own.length === keys.length && keys.every((k) => Object.hasOwn(x, k))
}
function isMoney(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
}
function isCount(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 1
}
function isName(x: unknown): x is string {
  return typeof x === 'string' && x.trim() !== ''
}
function isTime(x: unknown): x is string {
  return typeof x === 'string' && !Number.isNaN(Date.parse(x))
}

function parseItem(raw: unknown): ReceiptItem | null {
  if (!isObject(raw) || !hasExactKeys(raw, ['item_name', 'variant_name', 'options', 'quantity', 'line_total'])) return null
  if (!isName(raw.item_name) || !isName(raw.variant_name)) return null
  if (!isCount(raw.quantity) || !isMoney(raw.line_total)) return null
  if (!Array.isArray(raw.options) || !raw.options.every(isName)) return null
  return {
    itemName: raw.item_name,
    variantName: raw.variant_name,
    options: raw.options as string[],
    quantity: raw.quantity,
    lineTotal: raw.line_total,
  }
}

/** customer_get_receipt's answer, or null for anything not exactly that shape. */
export function parseReceipt(data: unknown): ReceiptAnswer | null {
  if (!isObject(data) || !hasExactKeys(data, ['receipt'])) return null
  const raw = data.receipt
  if (raw === null) return { receipt: null }
  if (!isObject(raw) || !hasExactKeys(raw, ['paid_at', 'method', 'total', 'items'])) return null
  if (!isTime(raw.paid_at) || (raw.method !== 'cash' && raw.method !== 'transfer')) return null
  if (!isMoney(raw.total) || !Array.isArray(raw.items)) return null
  const items: ReceiptItem[] = []
  for (const it of raw.items as unknown[]) {
    const item = parseItem(it)
    if (!item) return null
    items.push(item)
  }
  return { receipt: { paidAt: raw.paid_at, method: raw.method, total: raw.total, items } }
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

/** Not found is an answer ({receipt: null}); everything else that goes wrong is "failed". */
export type ReceiptOutcome = { kind: 'ok'; answer: ReceiptAnswer } | { kind: 'failed' }

export const RECEIPT_TIMEOUT_MS = 15_000

type RpcAnswer = PromiseLike<{ data: unknown; error: unknown }>
/** The part of the Supabase client used here (rpc(...).abortSignal(...)). */
export type ReceiptClient = {
  rpc(fn: string, args: Record<string, unknown>): { abortSignal(signal: AbortSignal): RpcAnswer }
}

/** One rpc answer ({ data, error }) -> one outcome. The error itself is never kept. */
export function classifyReceiptResult(result: { data?: unknown; error?: unknown }): ReceiptOutcome {
  if (result.error !== null && result.error !== undefined) return { kind: 'failed' }
  const answer = parseReceipt(result.data)
  return answer ? { kind: 'ok', answer } : { kind: 'failed' }
}

export async function fetchReceipt(
  client: ReceiptClient,
  token: string,
  timeoutMs: number = RECEIPT_TIMEOUT_MS,
): Promise<ReceiptOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const result = await client.rpc('customer_get_receipt', { p_token: token }).abortSignal(controller.signal)
    return classifyReceiptResult(result)
  } catch {
    return { kind: 'failed' }
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Screen state
// ---------------------------------------------------------------------------

export type ReceiptState =
  | { phase: 'loading' }
  | { phase: 'notFound' }
  | { phase: 'failed' }
  | { phase: 'ready'; receipt: Receipt }

export type ReceiptEvent = { type: 'start' } | { type: 'done'; outcome: ReceiptOutcome }

export const RECEIPT_INITIAL: ReceiptState = { phase: 'loading' }

export function nextReceiptState(prev: ReceiptState, event: ReceiptEvent): ReceiptState {
  if (event.type === 'start') {
    // A refetch keeps the receipt on screen; anything else starts from "loading".
    return prev.phase === 'ready' ? prev : { phase: 'loading' }
  }
  const { outcome } = event
  if (outcome.kind === 'ok') {
    const { receipt } = outcome.answer
    return receipt === null ? { phase: 'notFound' } : { phase: 'ready', receipt }
  }
  // failed: a receipt already on screen stays (a copy the customer saved cannot be taken back).
  return prev.phase === 'ready' ? prev : { phase: 'failed' }
}

// ---------------------------------------------------------------------------
// Display (words and the time only; money is shown as it was read)
// ---------------------------------------------------------------------------

const SHOP_PARTS = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Bangkok',
})
const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.']

/** "6 ธ.ค. 2569 · 14:32": the shop's time (Thailand), Buddhist year (+543), whatever the phone's zone. '' if unreadable. */
export function paidAtText(time: string): string {
  const ms = Date.parse(time)
  if (Number.isNaN(ms)) return ''
  const p = Object.fromEntries(SHOP_PARTS.formatToParts(ms).map((x) => [x.type, x.value]))
  return `${Number(p.day)} ${THAI_MONTHS[Number(p.month) - 1]} ${Number(p.year) + 543} · ${p.hour}:${p.minute}`
}

export type ReceiptLine = {
  name: string
  variant: string | null
  options: string | null
  quantity: number
  price: number
}
export type ReceiptView = { paidAt: string; method: 'cash' | 'transfer'; total: number; lines: ReceiptLine[] }

export function receiptView(receipt: Receipt): ReceiptView {
  return {
    paidAt: paidAtText(receipt.paidAt),
    method: receipt.method,
    total: receipt.total,
    lines: receipt.items.map((it) => ({
      name: it.itemName,
      variant: it.variantName === SINGLE_PRICE_VARIANT ? null : it.variantName,
      options: it.options.length === 0 ? null : it.options.join(' · '),
      quantity: it.quantity,
      price: it.lineTotal,
    })),
  }
}
