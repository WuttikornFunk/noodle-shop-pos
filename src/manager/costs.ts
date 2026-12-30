// The costs of manager_get_costs, and one manager_set_cost. Its own saving:
// the price is another one (sheet-save.ts puts the two together). cost and
// profit are null when no cost is entered; the profit is the database's (D3).

import type { RpcClient } from '../customer/send-order'
import { hasKeys, isCount, isObject, time } from '../kitchen/board'
import { parseLast, type LastChange, type PriceKind } from './menu'
import { SAVE_TIMEOUT_MS } from './save'

export type Cost = { cost: number | null; profit: number | null; lastChange: LastChange }
export type Costs = Record<PriceKind, Map<number, Cost>>

export type CostChange = { kind: PriceKind; id: number; expected: number | null; cost: number | null }
export type CostOutcome = 'saved' | 'cost_changed' | 'invalid_cost' | 'not_allowed' | 'unsure'

export const COST_MAX = 1000

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x)

function parseRows(raw: unknown, idKey: string): Map<number, Cost> | null {
  if (!Array.isArray(raw)) return null
  const rows = new Map<number, Cost>()
  for (const r of raw as unknown[]) {
    if (!isObject(r) || !hasKeys(r, [idKey, 'price', 'cost', 'profit', 'last_change'])) return null
    const { cost, profit } = r
    const id = r[idKey]
    const lastChange = parseLast(r.last_change)
    if (!isCount(id) || rows.has(id) || !isInt(r.price) || lastChange === undefined) return null
    if (cost === null && profit === null) rows.set(id, { cost, profit, lastChange })
    else if (isInt(cost) && cost >= 0 && isInt(profit)) rows.set(id, { cost, profit, lastChange })
    else return null
  }
  return rows
}

export function parseCosts(data: unknown): Costs | null {
  if (!isObject(data) || !hasKeys(data, ['server_now', 'variants', 'options']) || time(data.server_now) === null) return null
  const variant = parseRows(data.variants, 'variant_id')
  const option = parseRows(data.options, 'option_id')
  return variant && option ? { variant, option } : null
}

export function classifyCost(result: { data?: unknown; error?: unknown }, change: CostChange): CostOutcome {
  const { data, error } = result
  if (error !== null && error !== undefined) {
    if (!isObject(error)) return 'unsure'
    const { code, message } = error
    if (code === '42501' || (code === 'P0001' && message === 'staff_not_allowed')) return 'not_allowed'
    if (code === 'P0001' && message === 'cost_changed') return 'cost_changed'
    return code === '22023' && message === 'invalid_cost' ? 'invalid_cost' : 'unsure'
  }
  if (!isObject(data) || !hasKeys(data, ['kind', 'id', 'changed', 'cost', 'price', 'profit', 'changed_at'])) return 'unsure'
  if (data.kind !== change.kind || data.id !== change.id || data.cost !== change.cost) return 'unsure'
  if (data.changed === true) return time(data.changed_at) === null ? 'unsure' : 'saved'
  return data.changed === false && data.changed_at === null ? 'saved' : 'unsure'
}

export async function sendCost(client: RpcClient, change: CostChange): Promise<CostOutcome> {
  try {
    const args = { p_kind: change.kind, p_id: change.id, p_expected_cost: change.expected, p_cost: change.cost }
    return classifyCost(await client.rpc('manager_set_cost', args).abortSignal(AbortSignal.timeout(SAVE_TIMEOUT_MS)), change)
  } catch {
    return 'unsure'
  }
}
