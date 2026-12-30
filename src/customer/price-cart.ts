// T5.3b: prices from the rpc price_cart (T5.3a). Money rule D3: every money
// figure on the customer pages (the price on "ใส่ตะกร้า", each cart line,
// the total) is a value price_cart returned. The page never adds,
// subtracts or multiplies money, and never shows a guessed or an old figure:
// while a request runs the state is "loading"; when it fails, "failed".
//
// Requests can overlap (the customer taps + three times). createPricer
// waits PRICE_DEBOUNCE_MS after the last change, and numbers its requests:
// an answer to anything but the latest request is dropped.
//
// T2.4 part 3: refresh() asks again for the same input without "loading": the
// answer on screen (price_cart's, for these very lines) stays until a newer
// one replaces it.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { OrderLine } from './cart.ts'

export type PricedLine =
  | { index: number; ok: true; unitPrice: number; lineTotal: number }
  | { index: number; ok: false; reason: string }

export type CartPrice = { lines: PricedLine[]; total: number; canSubmit: boolean }

export const PRICE_DEBOUNCE_MS = 300

function isMoney(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

/** Checks the shape of price_cart's answer; throws on anything unexpected (never a guessed figure). */
export function parsePriceCart(data: unknown, lineCount: number): CartPrice {
  if (!isObject(data) || !Array.isArray(data.lines) || data.lines.length !== lineCount) {
    throw new Error('price_cart: unexpected answer')
  }
  if (!isMoney(data.total) || typeof data.can_submit !== 'boolean') {
    throw new Error('price_cart: unexpected answer')
  }
  const lines = data.lines.map((raw: unknown, i: number): PricedLine => {
    if (!isObject(raw) || raw.index !== i || typeof raw.ok !== 'boolean') {
      throw new Error('price_cart: unexpected line')
    }
    if (raw.ok) {
      if (!isMoney(raw.unit_price) || !isMoney(raw.line_total)) throw new Error('price_cart: unexpected line')
      return { index: i, ok: true, unitPrice: raw.unit_price, lineTotal: raw.line_total }
    }
    if (typeof raw.reason !== 'string' || raw.reason === '') throw new Error('price_cart: unexpected line')
    return { index: i, ok: false, reason: raw.reason }
  })
  return { lines, total: data.total, canSubmit: data.can_submit }
}

export async function priceCart(client: Pick<SupabaseClient, 'rpc'>, lines: OrderLine[]): Promise<CartPrice> {
  const { data, error } = await client.rpc('price_cart', { p_lines: lines })
  // The error itself is not kept or logged.
  if (error) throw new Error('price_cart failed')
  return parsePriceCart(data, lines.length)
}

export type PriceState<I, R> =
  | { status: 'idle' }
  | { status: 'loading'; input: I }
  | { status: 'ready'; input: I; value: R }
  | { status: 'failed'; input: I }

export type Pricer<I> = {
  /** A new input: "loading" now, the request after the pause. */
  request(input: I): void
  /** Ask again for the last input (after "failed"). */
  retry(): void
  /**
   * Ask again for the last input, quietly: only a good answer is reported.
   * Nothing happens when there is no input, while a request is on its way,
   * or within `minGapMs` of the last one.
   */
  refresh(minGapMs?: number): void
  /** Stop: no timer left, and any answer still on its way is dropped. */
  cancel(): void
}

export function createPricer<I, R>(opts: {
  fetch: (input: I) => Promise<R>
  onChange: (state: PriceState<I, R>) => void
  delayMs?: number
}): Pricer<I> {
  const delay = opts.delayMs ?? PRICE_DEBOUNCE_MS
  let seq = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let last: { input: I } | null = null
  // the latest request waits its pause or its answer
  let pending = false
  let sentAt = 0

  const send = (mine: number, input: I, quiet: boolean) => {
    sentAt = Date.now()
    // via then(): a fetch that throws at once is a failure too
    Promise.resolve(input).then(opts.fetch).then(
      (value) => {
        if (mine !== seq) return
        pending = false
        opts.onChange({ status: 'ready', input, value })
      },
      () => {
        if (mine !== seq) return
        pending = false
        if (!quiet) opts.onChange({ status: 'failed', input })
      },
    )
  }

  const request = (input: I) => {
    const mine = ++seq
    last = { input }
    pending = true
    clearTimeout(timer)
    opts.onChange({ status: 'loading', input })
    timer = setTimeout(() => send(mine, input, false), delay)
  }

  return {
    request,
    retry: () => {
      if (last) request(last.input)
    },
    refresh: (minGapMs = 0) => {
      if (!last || pending || Date.now() - sentAt < minGapMs) return
      pending = true
      send(++seq, last.input, true)
    },
    cancel: () => {
      seq++
      last = null
      pending = false
      clearTimeout(timer)
    },
  }
}
