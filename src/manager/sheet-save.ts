// "ราคา / ทุน": one press of "ยืนยัน", up to two savings, the price first.
//
// They are two functions of the database, so one can be in without the other.
// The cost is sent only once the price is in for sure; the notice always says
// which of the two is in, and "ลองอีกครั้ง" sends only what is left.

import type { RpcClient } from '../customer/send-order'
import { COST_MAX, sendCost, type CostChange, type CostOutcome } from './costs'
import type { Change, PriceKind } from './menu'
import { noticeFor, sendChange, type ChangeOutcome, type Notice } from './save'
import { MANAGER_TEXT as T } from './texts'

export type PriceChange = Extract<Change, { type: 'price' }>

/** null = that one is not changed. */
export type SheetChange = { type: 'sheet'; kind: PriceKind; id: number; price: PriceChange | null; cost: CostChange | null }

export type SheetOutcome = { price: ChangeOutcome['kind'] | null; cost: CostOutcome | 'not_sent' | null }

type Senders = { price: (c: PriceChange) => Promise<ChangeOutcome>; cost: (c: CostChange) => Promise<CostOutcome> }

export const sheetSenders = (client: RpcClient): Senders => ({
  price: (c) => sendChange(client, c),
  cost: (c) => sendCost(client, c),
})

export async function sendSheet(change: SheetChange, send: Senders): Promise<SheetOutcome> {
  const price = change.price && (await send.price(change.price)).kind
  if (!change.cost) return { price, cost: null }
  if (price !== null && price !== 'saved') return { price, cost: 'not_sent' }
  return { price, cost: await send.cost(change.cost) }
}

function costReason(outcome: CostOutcome): string {
  switch (outcome) {
    case 'cost_changed':
      return T.menuChanged
    case 'invalid_cost':
      return T.invalidCost(COST_MAX)
    case 'not_allowed':
      return T.notAllowed
    default:
      return T.unsure
  }
}

export function sheetNotice({ price, cost }: SheetOutcome, change: SheetChange): Notice<SheetChange> {
  // The price did not go in for sure; the cost, if any, was not sent.
  if (price !== null && price !== 'saved' && change.price) {
    const { tone, text } = noticeFor({ kind: price }, change.price)
    return {
      tone,
      text: change.cost ? `${T.priceOnly}: ${text} · ${T.costNotSaved}` : text,
      retry: price === 'unsure' ? change : null,
    }
  }
  if (cost === null || cost === 'saved' || cost === 'not_sent') {
    return { tone: 'ok', text: price !== null && cost !== null ? T.bothSaved : T.saved, retry: null }
  }
  const retry = cost === 'unsure' ? { ...change, price: null } : null
  const tone = cost === 'cost_changed' || cost === 'invalid_cost' ? 'warn' : 'error'
  if (price === null) return { tone, text: costReason(cost), retry }
  return { tone, text: cost === 'unsure' ? T.priceSavedCostUnsure : `${T.priceSavedCostNot}: ${costReason(cost)}`, retry }
}
