// The four expenses of a month: the boxes, and one manager_set_expenses.
// An empty box is "not entered" (null), which is not 0.

import type { RpcClient } from '../customer/send-order'
import { hasKeys, isObject, time } from '../kitchen/board'
import { SAVE_TIMEOUT_MS, type Notice } from './save'
import { MANAGER_TEXT, OVERVIEW_TEXT as T } from './texts'

export const EXPENSE_KINDS = ['rent', 'wages', 'utilities', 'other'] as const
export type ExpenseKind = (typeof EXPENSE_KINDS)[number]
export type Amounts = Record<ExpenseKind, number | null>
export type AmountTexts = Record<ExpenseKind, string>

/** `expected`: what the database showed when the boxes were last compared with it. */
export type ExpensesChange = { month: string; expected: Amounts; amounts: Amounts }
export type ExpensesOutcome = 'saved' | 'expenses_changed' | 'not_allowed' | 'unsure'

export const EXPENSE_MAX = 10_000_000
export const EXPENSE_MAX_DIGITS = 8

const each = <T>(of: (kind: ExpenseKind) => T) => Object.fromEntries(EXPENSE_KINDS.map((k) => [k, of(k)])) as Record<ExpenseKind, T>

export function isAmounts(x: unknown): x is Amounts {
  if (!isObject(x) || !hasKeys(x, EXPENSE_KINDS)) return false
  return EXPENSE_KINDS.every((k) => {
    const n = x[k]
    return n === null || (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= EXPENSE_MAX)
  })
}

export const sameAmounts = (a: Amounts, b: Amounts) => EXPENSE_KINDS.every((k) => a[k] === b[k])

export const textsOf = (amounts: Amounts): AmountTexts => each((k) => (amounts[k] === null ? '' : String(amounts[k])))

/** undefined = not an amount. */
export function amountOf(text: string): number | null | undefined {
  if (text === '') return null
  if (!/^\d{1,8}$/.test(text)) return undefined
  const n = Number(text)
  return n <= EXPENSE_MAX ? n : undefined
}

export function amountsOf(texts: AmountTexts): Amounts | null {
  const amounts = each((k) => amountOf(texts[k]))
  return EXPENSE_KINDS.some((k) => amounts[k] === undefined) ? null : (amounts as Amounts)
}

/** Fills the empty boxes only: nothing that was typed is lost, and nothing is saved. */
export const fillFromPrevious = (texts: AmountTexts, previous: Amounts): AmountTexts =>
  each((k) => (texts[k] === '' ? textsOf(previous)[k] : texts[k]))

export function classifyExpenses(result: { data?: unknown; error?: unknown }, change: ExpensesChange): ExpensesOutcome {
  const { data, error } = result
  if (error !== null && error !== undefined) {
    if (!isObject(error)) return 'unsure'
    if (error.code === '42501' || (error.code === 'P0001' && error.message === 'staff_not_allowed')) return 'not_allowed'
    return error.code === 'P0001' && error.message === 'expenses_changed' ? 'expenses_changed' : 'unsure'
  }
  if (!isObject(data) || !hasKeys(data, ['month', 'changed', 'amounts', 'changed_at'])) return 'unsure'
  if (data.month !== change.month || !isAmounts(data.amounts) || !sameAmounts(data.amounts, change.amounts)) return 'unsure'
  if (data.changed === true) return time(data.changed_at) === null ? 'unsure' : 'saved'
  return data.changed === false && data.changed_at === null ? 'saved' : 'unsure'
}

export async function sendExpenses(client: RpcClient, change: ExpensesChange): Promise<ExpensesOutcome> {
  try {
    const args = { p_month: `${change.month}-01`, p_expected: change.expected, p_amounts: change.amounts }
    return classifyExpenses(await client.rpc('manager_set_expenses', args).abortSignal(AbortSignal.timeout(SAVE_TIMEOUT_MS)), change)
  } catch {
    return 'unsure'
  }
}

export function expensesNotice(outcome: ExpensesOutcome, change: ExpensesChange): Notice<ExpensesChange> {
  switch (outcome) {
    case 'saved':
      return { tone: 'ok', text: T.expensesSaved, retry: null }
    case 'expenses_changed':
      return { tone: 'warn', text: MANAGER_TEXT.menuChanged, retry: null }
    case 'not_allowed':
      return { tone: 'error', text: MANAGER_TEXT.notAllowed, retry: null }
    case 'unsure':
      return { tone: 'error', text: MANAGER_TEXT.unsure, retry: change }
  }
}
