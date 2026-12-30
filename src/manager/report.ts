// The answers of manager_report_day, manager_report_month and
// manager_report_year (supabase/migrations/20261229110000_manager_report.sql
// and 20261230100000_report_periods.sql). Strict parse, as menu.ts: anything
// not exactly that shape is null, and the screen treats it as a failed request.
//
// Money rule D3: every amount and percent is the database's. null means "not
// known", and is never turned into 0 here.

import { hasKeys, isCount, isObject, isText, time } from '../kitchen/board'
import type { Amounts, ExpenseKind } from './expenses'
import { EXPENSE_KINDS, isAmounts } from './expenses'
import { isDay } from './export/parse'
import { parseLast, type LastChange } from './menu'

export type Expenses = { amounts: Amounts; total: number | null; missing: ExpenseKind[] }

export type MonthFigures = {
  /** YYYY-MM */
  month: string
  complete: boolean
  sales: number
  knownCost: number
  salesUnknownCost: number
  grossProfit: number
  bills: number
  expenses: number | null
  netProfit: number | null
}

export type SoldItem = {
  /** null: the dish is gone from the menu */
  itemId: number | null
  name: string
  quantity: number
  sales: number
  salesUnknownCost: number
  grossProfit: number | null
  profitPerPiece: number | null
}

export type SoldCategory = { categoryId: number | null; name: string | null; sales: number; sharePercent: number | null }

export type Hour = { hour: number; bills: number; average: number }
/** An hour of one day: what it was, no average. */
export type DayHour = { hour: number; bills: number; sales: number }
/** A day of a month: YYYY-MM-DD */
export type DayFigures = { date: string; sales: number; bills: number }

export type Percents = {
  salesPercent: number | null
  grossProfitPercent: number | null
  billsPercent: number | null
  averageBillPercent: number | null
}
export type Compare = Percents & { from: string; to: string }

/** What the reports of a day, a month and a year all have. */
export type Totals = {
  serverNow: number
  complete: boolean
  sales: number
  salesUnknownCost: number
  grossProfit: number
  bills: number
  averageBill: number | null
  paidOptionsWithoutCost: number
}

export type DayReport = Totals & {
  /** YYYY-MM-DD */
  day: string
  compare: Percents & { day: string }
  hours: DayHour[]
  items: SoldItem[]
  categories: SoldCategory[]
}

export type YearReport = Totals & {
  /** YYYY, a Western year */
  year: string
  from: string
  to: string
  /** what is entered so far; null: nothing */
  expenses: number | null
  /** YYYY-MM of the months in use without all four expenses */
  monthsMissingExpenses: string[]
  /** null while one is missing */
  netProfit: number | null
  compare: Compare
  /** all twelve, the ones to come with zeros */
  months: MonthFigures[]
}

export type Report = Totals & {
  /** YYYY-MM */
  month: string
  from: string
  to: string
  expenses: Expenses & { lastChange: LastChange }
  netProfit: number | null
  previousExpenses: Expenses
  compare: Compare
  /** every day from `from` to `to` */
  days: DayFigures[]
  months: MonthFigures[]
  items: SoldItem[]
  categories: SoldCategory[]
  hours: Hour[]
  itemsWithoutCost: { itemId: number; name: string }[]
  optionsWithoutCost: { optionId: number; groupName: string; name: string }[]
  slowest: { itemId: number; name: string; quantity: number }[]
}

const TOTALS_KEYS = [
  'server_now', 'complete', 'sales', 'known_cost', 'sales_unknown_cost', 'gross_profit', 'bills', 'average_bill', 'paid_options_without_cost',
]
const REPORT_KEYS = [
  ...TOTALS_KEYS, 'month', 'from', 'to', 'expenses', 'net_profit', 'previous_expenses', 'compare', 'days', 'months', 'items',
  'categories', 'open_days', 'hours', 'items_without_cost', 'options_without_cost', 'slowest',
]
const DAY_KEYS = [...TOTALS_KEYS, 'day', 'compare', 'hours', 'items', 'categories']
const YEAR_KEYS = [...TOTALS_KEYS, 'year', 'from', 'to', 'expenses', 'months_missing_expenses', 'net_profit', 'compare', 'months']
const MONTH_KEYS = ['month', 'complete', 'sales', 'known_cost', 'sales_unknown_cost', 'gross_profit', 'bills', 'expenses', 'net_profit']
const EXPENSE_KEYS = [...EXPENSE_KINDS, 'total', 'missing']
const COMPARE_KEYS = [
  'sales', 'gross_profit', 'bills', 'average_bill',
  'sales_percent', 'gross_profit_percent', 'bills_percent', 'average_bill_percent',
]
const ITEM_KEYS = ['item_id', 'name', 'category_id', 'quantity', 'sales', 'sales_unknown_cost', 'gross_profit', 'profit_per_piece']
const CATEGORY_KEYS = ['category_id', 'name', 'quantity', 'sales', 'sales_unknown_cost', 'gross_profit', 'share_percent']

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x)
const isWhole = (x: unknown): x is number => isInt(x) && x >= 0
const orNull = <T>(x: unknown, is: (x: unknown) => x is T): x is T | null => x === null || is(x)

export function isMonth(x: unknown): x is string {
  return typeof x === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(x)
}

/** Every element parses, or the whole list is null. */
function listOf<T>(raw: unknown, parse: (x: Record<string, unknown>) => T | null, keys: readonly string[]): T[] | null {
  if (!Array.isArray(raw)) return null
  const list: T[] = []
  for (const x of raw as unknown[]) {
    const t = isObject(x) && hasKeys(x, keys) ? parse(x) : null
    if (t === null) return null
    list.push(t)
  }
  return list
}

function parseExpenses(raw: Record<string, unknown>): Expenses | null {
  const { rent, wages, utilities, other, total, missing } = raw
  const amounts = { rent, wages, utilities, other }
  if (!isAmounts(amounts) || !orNull(total, isWhole) || !Array.isArray(missing)) return null
  const empty = EXPENSE_KINDS.filter((k) => amounts[k] === null)
  if (missing.length !== empty.length || !empty.every((k) => missing.includes(k))) return null
  return { amounts, total, missing: empty }
}

function parseMonth(m: Record<string, unknown>): MonthFigures | null {
  const { month, complete, sales, known_cost, sales_unknown_cost, gross_profit, bills, expenses, net_profit } = m
  if (!isMonth(month) || typeof complete !== 'boolean' || !isWhole(sales) || !isWhole(known_cost)) return null
  if (!isWhole(sales_unknown_cost) || !isInt(gross_profit) || !isWhole(bills)) return null
  if (!orNull(expenses, isWhole) || !orNull(net_profit, isInt)) return null
  return {
    month,
    complete,
    sales,
    knownCost: known_cost,
    salesUnknownCost: sales_unknown_cost,
    grossProfit: gross_profit,
    bills,
    expenses,
    netProfit: net_profit,
  }
}

function parseItem(i: Record<string, unknown>): SoldItem | null {
  const { item_id, name, category_id, quantity, sales, sales_unknown_cost, gross_profit, profit_per_piece } = i
  if (!orNull(item_id, isCount) || !orNull(category_id, isCount) || !isText(name) || !isCount(quantity)) return null
  if (!isWhole(sales) || !isWhole(sales_unknown_cost)) return null
  if (!orNull(gross_profit, isInt) || !orNull(profit_per_piece, isInt)) return null
  return {
    itemId: item_id,
    name,
    quantity,
    sales,
    salesUnknownCost: sales_unknown_cost,
    grossProfit: gross_profit,
    profitPerPiece: profit_per_piece,
  }
}

function parseCategory(c: Record<string, unknown>): SoldCategory | null {
  const { category_id, name, sales, share_percent } = c
  if (!orNull(category_id, isCount) || !orNull(name, isText) || !isWhole(sales) || !orNull(share_percent, isWhole)) return null
  return { categoryId: category_id, name, sales, sharePercent: share_percent }
}

function parsePercents(raw: Record<string, unknown>): Percents | null {
  const { sales_percent, gross_profit_percent, bills_percent, average_bill_percent } = raw
  if (!orNull(sales_percent, isInt) || !orNull(gross_profit_percent, isInt)) return null
  if (!orNull(bills_percent, isInt) || !orNull(average_bill_percent, isInt)) return null
  return {
    salesPercent: sales_percent,
    grossProfitPercent: gross_profit_percent,
    billsPercent: bills_percent,
    averageBillPercent: average_bill_percent,
  }
}

/** Two stretches of days; `period`: the key that names the one before. */
function parseCompare(raw: unknown, period: 'month' | 'year'): Compare | null {
  if (!isObject(raw) || !hasKeys(raw, [...COMPARE_KEYS, period, 'from', 'to'])) return null
  const { from, to } = raw
  const percents = parsePercents(raw)
  return percents && isDay(from) && isDay(to) ? { from, to, ...percents } : null
}

function parseTotals(data: Record<string, unknown>): Totals | null {
  const { complete, sales, known_cost, sales_unknown_cost, gross_profit, bills, average_bill, paid_options_without_cost } = data
  const serverNow = time(data.server_now)
  if (serverNow === null || typeof complete !== 'boolean') return null
  if (!isWhole(sales) || !isWhole(known_cost) || !isWhole(sales_unknown_cost) || !isInt(gross_profit)) return null
  if (!isWhole(bills) || !orNull(average_bill, isWhole) || !isWhole(paid_options_without_cost)) return null
  return {
    serverNow,
    complete,
    sales,
    salesUnknownCost: sales_unknown_cost,
    grossProfit: gross_profit,
    bills,
    averageBill: average_bill,
    paidOptionsWithoutCost: paid_options_without_cost,
  }
}

/** All 24 hours, in order. */
const isWholeDay = (hours: readonly { hour: number }[]) => hours.length === 24 && hours.every((h, i) => h.hour === i)

export function parseDayReport(data: unknown): DayReport | null {
  if (!isObject(data) || !hasKeys(data, DAY_KEYS)) return null
  const { day, compare } = data
  const totals = parseTotals(data)
  if (!totals || !isDay(day)) return null
  if (!isObject(compare) || !hasKeys(compare, [...COMPARE_KEYS, 'day']) || !isDay(compare.day)) return null
  const percents = parsePercents(compare)
  const hours = listOf(
    data.hours,
    ({ hour, bills, sales }) => (isWhole(hour) && isWhole(bills) && isWhole(sales) ? { hour, bills, sales } : null),
    ['hour', 'bills', 'sales'],
  )
  const items = listOf(data.items, parseItem, ITEM_KEYS)
  const categories = listOf(data.categories, parseCategory, CATEGORY_KEYS)
  if (!percents || !hours || !isWholeDay(hours) || !items || !categories) return null
  return { ...totals, day, compare: { day: compare.day, ...percents }, hours, items, categories }
}

export function parseYearReport(data: unknown): YearReport | null {
  if (!isObject(data) || !hasKeys(data, YEAR_KEYS)) return null
  const { year, from, to, expenses, net_profit, months_missing_expenses: missing } = data
  const totals = parseTotals(data)
  const compare = parseCompare(data.compare, 'year')
  const months = listOf(data.months, parseMonth, MONTH_KEYS)
  if (!totals || !compare || !months || !isWhole(year) || !isDay(from) || !isDay(to)) return null
  if (months.length !== 12 || months.some((m, i) => m.month !== `${year}-${String(i + 1).padStart(2, '0')}`)) return null
  if (!orNull(expenses, isWhole) || !orNull(net_profit, isInt)) return null
  if (!Array.isArray(missing) || !missing.every(isMonth)) return null
  return { ...totals, year: String(year), from, to, expenses, monthsMissingExpenses: missing, netProfit: net_profit, compare, months }
}

export function parseReport(data: unknown): Report | null {
  if (!isObject(data) || !hasKeys(data, REPORT_KEYS)) return null
  const { month, from, to } = data
  const totals = parseTotals(data)
  if (!totals || !isMonth(month) || !isDay(from) || !isDay(to)) return null
  if (!orNull(data.net_profit, isInt) || !isWhole(data.open_days)) return null

  if (!isObject(data.expenses) || !hasKeys(data.expenses, [...EXPENSE_KEYS, 'last_change'])) return null
  if (!isObject(data.previous_expenses) || !hasKeys(data.previous_expenses, EXPENSE_KEYS)) return null
  const expenses = parseExpenses(data.expenses)
  const previousExpenses = parseExpenses(data.previous_expenses)
  const lastChange = parseLast(data.expenses.last_change)
  const compare = parseCompare(data.compare, 'month')
  if (!expenses || !previousExpenses || lastChange === undefined || !compare) return null

  const days = listOf(
    data.days,
    ({ date, sales, bills }) => (isDay(date) && isWhole(sales) && isWhole(bills) ? { date, sales, bills } : null),
    ['date', 'sales', 'bills'],
  )
  const months = listOf(data.months, parseMonth, MONTH_KEYS)
  const items = listOf(data.items, parseItem, ITEM_KEYS)
  const categories = listOf(data.categories, parseCategory, CATEGORY_KEYS)
  const hours = listOf(
    data.hours,
    ({ hour, bills: n, average }) =>
      isWhole(hour) && isWhole(n) && typeof average === 'number' && average >= 0 ? { hour, bills: n, average } : null,
    ['hour', 'bills', 'average'],
  )
  const itemsWithoutCost = listOf(
    data.items_without_cost,
    ({ item_id, name }) => (isCount(item_id) && isText(name) ? { itemId: item_id, name } : null),
    ['item_id', 'name', 'variants', 'sales_unknown_cost'],
  )
  const optionsWithoutCost = listOf(
    data.options_without_cost,
    ({ option_id, group_name, name }) =>
      isCount(option_id) && isText(group_name) && isText(name) ? { optionId: option_id, groupName: group_name, name } : null,
    ['option_id', 'group_name', 'name', 'price'],
  )
  const slowest = listOf(
    data.slowest,
    ({ item_id, name, quantity }) => (isCount(item_id) && isText(name) && isWhole(quantity) ? { itemId: item_id, name, quantity } : null),
    ['item_id', 'name', 'quantity', 'sales'],
  )
  if (!months || months.length !== 6 || !items || !categories) return null
  // Every day from the 1st to `to`, none left out.
  if (!days || days.length !== Number(to.slice(8)) || days.some((d, i) => d.date !== `${month}-${String(i + 1).padStart(2, '0')}`)) return null
  if (!hours || !isWholeDay(hours)) return null
  if (!itemsWithoutCost || !optionsWithoutCost || !slowest) return null

  return {
    ...totals,
    month,
    from,
    to,
    expenses: { ...expenses, lastChange },
    netProfit: data.net_profit,
    previousExpenses,
    compare,
    days,
    months,
    items,
    categories,
    hours,
    itemsWithoutCost,
    optionsWithoutCost,
    slowest,
  }
}
