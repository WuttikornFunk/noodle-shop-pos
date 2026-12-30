// T2.4 part 2: the answers of manager_get_menu, manager_set_price and
// manager_set_available (docs/design/manager-ui.md section 3).
//
// Strict parse, as waiter_get_tables (src/waiter/tables.ts): every field has
// its type, an object has exactly its keys, ids are unique. Anything else is
// null: the screen treats it as a failed request, never as data.
//
// Money rule D3: prices are shown and sent back as the database sent them;
// nothing here computes money.

import { hasKeys, isCount, isObject, isText, time } from '../kitchen/board'

export type LastChange = { byName: string; at: number } | null

export type ManagerVariant = {
  variantId: number
  name: string
  price: number
  isAvailable: boolean
  needsConfirm: boolean
  lastChange: LastChange
}

export type ManagerItem = {
  itemId: number
  name: string
  isAvailable: boolean
  needsConfirm: boolean
  lastChange: LastChange
  variants: ManagerVariant[]
}

export type ManagerCategory = { categoryId: number; name: string; items: ManagerItem[] }

export type ManagerOption = {
  optionId: number
  name: string
  priceDelta: number
  isAvailable: boolean
  needsConfirm: boolean
  lastChange: LastChange
}

export type ManagerGroup = {
  groupId: number
  name: string
  minSelect: number
  maxSelect: number
  needsConfirm: boolean
  /** how many menu items use this group */
  itemCount: number
  options: ManagerOption[]
}

export type ManagerMenu = { categories: ManagerCategory[]; optionGroups: ManagerGroup[] }

export type PriceKind = 'variant' | 'option'
export type AvailableKind = 'item' | 'variant' | 'option'

/** One change the manager asks for. `expected` is the value read from the database. */
export type Change =
  | { type: 'price'; kind: PriceKind; id: number; expected: number; price: number }
  | { type: 'available'; kind: AvailableKind; id: number; expected: boolean; available: boolean }

const MENU_KEYS = ['server_now', 'categories', 'option_groups']
const CATEGORY_KEYS = ['category_id', 'name', 'items']
const ITEM_KEYS = ['item_id', 'name', 'is_available', 'needs_confirm', 'last_change', 'variants']
const VARIANT_KEYS = ['variant_id', 'name', 'price', 'is_available', 'needs_confirm', 'last_change']
const GROUP_KEYS = ['group_id', 'name', 'min_select', 'max_select', 'needs_confirm', 'item_count', 'options']
const OPTION_KEYS = ['option_id', 'name', 'price_delta', 'is_available', 'needs_confirm', 'last_change']
const LAST_KEYS = ['by_name', 'at']

function isWhole(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
}

/** A list where every element parses and no id comes twice (`ids` is shared across the document). */
function parseList<T>(raw: unknown, parse: (x: unknown) => T | null, id: (t: T) => number, ids = new Set<number>()): T[] | null {
  if (!Array.isArray(raw)) return null
  const list: T[] = []
  for (const x of raw as unknown[]) {
    const t = parse(x)
    if (t === null || ids.has(id(t))) return null
    ids.add(id(t))
    list.push(t)
  }
  return list
}

/** undefined = not a valid last_change (null is a valid one). */
export function parseLast(raw: unknown): LastChange | undefined {
  if (raw === null) return null
  if (!isObject(raw) || !hasKeys(raw, LAST_KEYS)) return undefined
  const at = time(raw.at)
  if (!isText(raw.by_name) || at === null) return undefined
  return { byName: raw.by_name, at }
}

/** The fields an item, a variant and an option share. */
function parseRow(raw: Record<string, unknown>) {
  const lastChange = parseLast(raw.last_change)
  if (!isText(raw.name) || typeof raw.is_available !== 'boolean' || typeof raw.needs_confirm !== 'boolean') return null
  if (lastChange === undefined) return null
  return { name: raw.name, isAvailable: raw.is_available, needsConfirm: raw.needs_confirm, lastChange }
}

function parseVariant(raw: unknown): ManagerVariant | null {
  if (!isObject(raw) || !hasKeys(raw, VARIANT_KEYS)) return null
  const row = parseRow(raw)
  if (!row || !isCount(raw.variant_id) || !isWhole(raw.price)) return null
  return { variantId: raw.variant_id, price: raw.price, ...row }
}

function parseOption(raw: unknown): ManagerOption | null {
  if (!isObject(raw) || !hasKeys(raw, OPTION_KEYS)) return null
  const row = parseRow(raw)
  if (!row || !isCount(raw.option_id) || !isWhole(raw.price_delta)) return null
  return { optionId: raw.option_id, priceDelta: raw.price_delta, ...row }
}

/** manager_get_menu's answer, or null for anything not exactly that shape. */
export function parseManagerMenu(data: unknown): ManagerMenu | null {
  if (!isObject(data) || !hasKeys(data, MENU_KEYS) || time(data.server_now) === null) return null
  const itemIds = new Set<number>()
  const variantIds = new Set<number>()
  const optionIds = new Set<number>()

  const parseItem = (raw: unknown): ManagerItem | null => {
    if (!isObject(raw) || !hasKeys(raw, ITEM_KEYS)) return null
    const row = parseRow(raw)
    const variants = parseList(raw.variants, parseVariant, (v) => v.variantId, variantIds)
    if (!row || !isCount(raw.item_id) || !variants) return null
    return { itemId: raw.item_id, variants, ...row }
  }
  const parseCategory = (raw: unknown): ManagerCategory | null => {
    if (!isObject(raw) || !hasKeys(raw, CATEGORY_KEYS)) return null
    const items = parseList(raw.items, parseItem, (i) => i.itemId, itemIds)
    if (!isCount(raw.category_id) || !isText(raw.name) || !items) return null
    return { categoryId: raw.category_id, name: raw.name, items }
  }
  const parseGroup = (raw: unknown): ManagerGroup | null => {
    if (!isObject(raw) || !hasKeys(raw, GROUP_KEYS)) return null
    const options = parseList(raw.options, parseOption, (o) => o.optionId, optionIds)
    const { group_id, name, min_select, max_select, needs_confirm, item_count } = raw
    if (!isCount(group_id) || !isText(name) || !options || typeof needs_confirm !== 'boolean') return null
    if (!isWhole(min_select) || !isWhole(max_select) || !isWhole(item_count)) return null
    return {
      groupId: group_id,
      name,
      minSelect: min_select,
      maxSelect: max_select,
      needsConfirm: needs_confirm,
      itemCount: item_count,
      options,
    }
  }

  const categories = parseList(data.categories, parseCategory, (c) => c.categoryId)
  const optionGroups = parseList(data.option_groups, parseGroup, (g) => g.groupId)
  return categories && optionGroups ? { categories, optionGroups } : null
}

/**
 * The answer of manager_set_price / manager_set_available to `change`, or
 * null. It must be about the same row and the same new value. changed_at is
 * null exactly when changed is false (the row already had that value).
 */
export function parseChangeAnswer(data: unknown, change: Change): { changed: boolean } | null {
  const field = change.type === 'price' ? 'price' : 'is_available'
  const value = change.type === 'price' ? change.price : change.available
  if (!isObject(data) || !hasKeys(data, ['kind', 'id', 'changed', field, 'changed_at'])) return null
  if (data.kind !== change.kind || data.id !== change.id || data[field] !== value) return null
  const { changed, changed_at } = data
  if (typeof changed !== 'boolean') return null
  if (changed ? time(changed_at) === null : changed_at !== null) return null
  return { changed }
}
