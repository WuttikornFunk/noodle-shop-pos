// T5.3b: React glue for createPricer (price-cart.ts). Rule D3: the figures
// shown are price_cart's; "loading" / "failed" otherwise, never an old one.

import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import type { OrderLine } from './cart'
import { createPricer, priceCart, type CartPrice, type Pricer, type PriceState } from './price-cart'

export type PriceView =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; price: CartPrice }
  | { status: 'failed'; retry: () => void }

/**
 * Prices `lines` (null or [] = nothing to price). `lines` must keep the same
 * identity while it does not change (useMemo), since a state is only used
 * when it was made for exactly these lines.
 *
 * T5.4b: a new `refreshKey` asks again for the same lines (after the
 * database refused an order, so the refused line gets marked).
 */
export function usePrice(lines: OrderLine[] | null, refreshKey = 0): PriceView {
  return usePricer(lines, refreshKey).view
}

/** usePrice, plus the quiet refresh of createPricer (T2.4 part 3, the cart). */
export function usePricer(
  lines: OrderLine[] | null,
  refreshKey = 0,
): { view: PriceView; refresh: (minGapMs?: number) => void } {
  const [state, setState] = useState<PriceState<OrderLine[], CartPrice>>({ status: 'idle' })
  const pricer = useRef<Pricer<OrderLine[]> | null>(null)

  useEffect(() => {
    const p = createPricer<OrderLine[], CartPrice>({
      fetch: (input) => priceCart(supabase, input),
      onChange: setState,
    })
    pricer.current = p
    return () => {
      p.cancel()
      pricer.current = null
    }
  }, [])

  useEffect(() => {
    const p = pricer.current
    if (!p) return
    // Nothing to price: drop any answer on its way (idle is derived below).
    if (lines === null || lines.length === 0) p.cancel()
    else p.request(lines)
  }, [lines, refreshKey])

  const retry = useCallback(() => pricer.current?.retry(), [])
  const refresh = useCallback((minGapMs?: number) => pricer.current?.refresh(minGapMs), [])

  const view = (): PriceView => {
    if (lines === null || lines.length === 0) return { status: 'idle' }
    // A state made for other lines (one render before the effect runs) is
    // never shown: that would be an old figure.
    if (state.status === 'idle' || state.input !== lines) return { status: 'loading' }
    if (state.status === 'loading') return { status: 'loading' }
    if (state.status === 'failed') return { status: 'failed', retry }
    return { status: 'ready', price: state.value }
  }
  return { view: view(), refresh }
}
