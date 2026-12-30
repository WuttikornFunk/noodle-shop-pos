// T2.4 part 2: one change, from the press to the notice. Pure (the screen's
// hook is use-manager-menu.ts). Design: docs/design/manager-ui.md section 4.
//
// Success only when the database's answer passes the strict parser
// (parseChangeAnswer). A refusal with its own reason code is told apart;
// anything else (network, time limit, garbled answer, unknown code) is
// "unsure": the change MAY be saved, so it is never shown as saved, the menu
// is read again, and the same change can be sent again (the database answers
// changed: false when it is already there).
//
// Nothing is optimistic: the screen keeps showing what it last read until the
// answer came and the menu was loaded again.

import type { RpcClient } from '../customer/send-order'
import { isObject } from '../kitchen/board'
import { parseChangeAnswer, type Change, type PriceKind } from './menu'
import { MANAGER_TEXT as T } from './texts'

export const SAVE_TIMEOUT_MS = 20_000
export const PRICE_RANGE: Record<PriceKind, { min: number; max: number }> = {
  variant: { min: 1, max: 1000 },
  option: { min: 0, max: 1000 },
}
/** Digits in the price box. */
export const PRICE_MAX_DIGITS = 4

export type ChangeOutcome = { kind: 'saved' | 'menu_changed' | 'invalid_price' | 'not_allowed' | 'unsure' }

export type Notice<C = Change> = { tone: 'ok' | 'warn' | 'error'; text: string; retry: C | null }

export type SaveState<C = Change> = { saving: C | null; notice: Notice<C> | null }

export function rpcFor(change: Change): { fn: string; args: Record<string, unknown> } {
  return change.type === 'price'
    ? {
        fn: 'manager_set_price',
        args: { p_kind: change.kind, p_id: change.id, p_expected_price: change.expected, p_price: change.price },
      }
    : {
        fn: 'manager_set_available',
        args: { p_kind: change.kind, p_id: change.id, p_expected: change.expected, p_available: change.available },
      }
}

/** One rpc answer ({ data, error } of supabase-js) -> one outcome. */
export function classifyChange(result: { data?: unknown; error?: unknown }, change: Change): ChangeOutcome {
  const { data, error } = result
  if (error !== null && error !== undefined) {
    if (!isObject(error)) return { kind: 'unsure' }
    const { code, message } = error
    // 42501: no execute right (not logged in any more).
    if (code === '42501') return { kind: 'not_allowed' }
    if (code === 'P0001' && message === 'staff_not_allowed') return { kind: 'not_allowed' }
    if (code === 'P0001' && message === 'menu_changed') return { kind: 'menu_changed' }
    if (code === '22023' && message === 'invalid_price') return { kind: 'invalid_price' }
    return { kind: 'unsure' }
  }
  return parseChangeAnswer(data, change) ? { kind: 'saved' } : { kind: 'unsure' }
}

export async function sendChange(client: RpcClient, change: Change, timeoutMs: number = SAVE_TIMEOUT_MS): Promise<ChangeOutcome> {
  const { fn, args } = rpcFor(change)
  try {
    return classifyChange(await client.rpc(fn, args).abortSignal(AbortSignal.timeout(timeoutMs)), change)
  } catch {
    return { kind: 'unsure' }
  }
}

function switchesOff(change: Change): boolean {
  return change.type === 'available' && !change.available
}

export function noticeFor(outcome: ChangeOutcome, change: Change): Notice {
  switch (outcome.kind) {
    case 'saved':
      return { tone: 'ok', text: switchesOff(change) ? `${T.saved} · ${T.ordersKept}` : T.saved, retry: null }
    case 'menu_changed':
      return { tone: 'warn', text: T.menuChanged, retry: null }
    case 'invalid_price': {
      const range = PRICE_RANGE[change.kind === 'option' ? 'option' : 'variant']
      return { tone: 'warn', text: T.invalidPrice(range.min, range.max), retry: null }
    }
    case 'not_allowed':
      return { tone: 'error', text: T.notAllowed, retry: null }
    case 'unsure':
      return { tone: 'error', text: T.unsure, retry: change }
  }
}

/**
 * One change at a time. "saving" lasts until the database answered AND the
 * menu was loaded again, so a switch never shows a guess. `send` answers with
 * the notice to show then.
 */
export function createSaverOf<C>(deps: {
  send: (change: C) => Promise<Notice<C>>
  /** read the figures again; must not reject */
  reload: () => Promise<void>
  onState: (state: SaveState<C>) => void
}) {
  let busy = false
  return {
    async save(change: C): Promise<void> {
      // Changes at once: two taps in one frame cannot both pass.
      if (busy) return
      busy = true
      deps.onState({ saving: change, notice: null })
      const notice = await deps.send(change)
      await deps.reload()
      busy = false
      deps.onState({ saving: null, notice })
    },
    dismiss(): void {
      if (!busy) deps.onState({ saving: null, notice: null })
    },
  }
}

/** The saver of one change of the menu. */
export function createSaver(deps: {
  send: (change: Change) => Promise<ChangeOutcome>
  reload: () => Promise<void>
  onState: (state: SaveState) => void
}) {
  return createSaverOf<Change>({ ...deps, send: async (change) => noticeFor(await deps.send(change), change) })
}

/** The price box: ASCII digits only. */
export function parsePriceText(text: string): number | null {
  return /^\d{1,4}$/.test(text) ? Number(text) : null
}

export function priceInRange(kind: PriceKind, price: number): boolean {
  return price >= PRICE_RANGE[kind].min && price <= PRICE_RANGE[kind].max
}
