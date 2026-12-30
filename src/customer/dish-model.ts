// T5.3b: the dish page (/t/:token/item/:itemId), choosing a variant and
// options. Pure functions, no I/O.
//
// Money rule D3: nothing here adds, subtracts or multiplies money. Variant
// and option prices are only shown as read (menu_variants.price,
// options.price_delta, e.g. "+10"); the price of the dish is price_cart's.
// Design: docs/design/customer-ui.md ("หน้าเลือกตัวเลือก").

import type { Dining, LineDisplay, OrderLine } from './cart.ts'
import {
  menuImageUrl,
  placeholderIconFor,
  type CategoryRow,
  type ItemRow,
  type PlaceholderIcon,
  type VariantRow,
} from './menu-model.ts'

export type GroupRow = { id: number; name: string; min_select: number; max_select: number }

export type OptionRow = {
  id: number
  group_id: number
  name: string
  price_delta: number
  max_quantity: number
  is_default: boolean
  sort_order: number
  is_available: boolean
}

export type ItemGroupRow = { item_id: number; group_id: number; sort_order: number }

export type DishGroup = { id: number; name: string; min: number; max: number; options: OptionRow[] }

export type Dish = {
  id: number
  name: string
  imageUrl: string | null
  icon: PlaceholderIcon
  /** menu_items.is_available */
  available: boolean
  variants: VariantRow[]
  groups: DishGroup[]
}

export type Selection = {
  variantId: number | null
  /** option id -> quantity (> 0). Not chosen = no key. */
  options: Record<number, number>
  dining: Dining
  note: string
  quantity: number
}

export const NOTE_MAX = 100

const REGULAR = 'ธรรมดา'
const SPECIAL = 'พิเศษ'

function bySortOrder<T extends { sort_order: number; id: number }>(a: T, b: T): number {
  return a.sort_order - b.sort_order || a.id - b.id
}

// ---------------------------------------------------------------------------
// Rows -> dishes
// ---------------------------------------------------------------------------

export function buildDishes(
  categories: readonly CategoryRow[],
  items: readonly ItemRow[],
  variants: readonly VariantRow[],
  groups: readonly GroupRow[],
  options: readonly OptionRow[],
  links: readonly ItemGroupRow[],
): Map<number, Dish> {
  const categoryName = new Map(categories.map((c) => [c.id, c.name]))
  const groupById = new Map(groups.map((g) => [g.id, g]))
  const optionsByGroup = new Map<number, OptionRow[]>()
  for (const o of [...options].sort(bySortOrder)) {
    const list = optionsByGroup.get(o.group_id)
    if (list) list.push(o)
    else optionsByGroup.set(o.group_id, [o])
  }

  const dishes = new Map<number, Dish>()
  for (const item of items) {
    const own = links
      .filter((l) => l.item_id === item.id && groupById.has(l.group_id))
      .sort((a, b) => a.sort_order - b.sort_order || a.group_id - b.group_id)
    dishes.set(item.id, {
      id: item.id,
      name: item.name,
      imageUrl: menuImageUrl(item.image_path),
      icon: placeholderIconFor(categoryName.get(item.category_id) ?? ''),
      available: item.is_available,
      variants: variants.filter((v) => v.item_id === item.id).sort(bySortOrder),
      groups: own.map((l) => {
        const g = groupById.get(l.group_id)!
        return { id: g.id, name: g.name, min: g.min_select, max: g.max_select, options: optionsByGroup.get(g.id) ?? [] }
      }),
    })
  }
  return dishes
}

/** The dish can be ordered at all: the item is on sale and at least one variant is. */
export function canOrderDish(dish: Dish): boolean {
  return dish.available && dish.variants.some((v) => v.is_available)
}

// ---------------------------------------------------------------------------
// Variants
// ---------------------------------------------------------------------------

export type VariantMode = 'single' | 'size' | 'choose'

/** Decided on every variant row, on sale or not, so the page does not change shape when one sells out. */
export function variantMode(variants: readonly VariantRow[]): VariantMode {
  if (variants.length <= 1) return 'single'
  if (variants.length === 2 && variants.some((v) => v.name === REGULAR) && variants.some((v) => v.name === SPECIAL)) {
    return 'size'
  }
  return 'choose'
}

export function variantHeading(mode: VariantMode): string | null {
  return mode === 'single' ? null : mode === 'size' ? 'ขนาด' : 'เลือกแบบ'
}

function variantLabel(mode: VariantMode): string {
  return mode === 'size' ? 'ขนาด' : 'แบบ'
}

// ---------------------------------------------------------------------------
// Starting choice
// ---------------------------------------------------------------------------

/**
 * One variant: picked. ธรรมดา/พิเศษ: ธรรมดา picked. Other variants (the meat
 * of a made-to-order dish): nothing picked, the customer chooses (owner).
 * is_default options on sale are ticked. A required one-of group (noodle
 * type) has nothing picked (owner).
 */
export function initialSelection(dish: Dish, dining: Dining = 'dine_in'): Selection {
  const mode = variantMode(dish.variants)
  let variantId: number | null = null
  if (mode === 'single') {
    const only = dish.variants[0]
    variantId = only && only.is_available ? only.id : null
  } else if (mode === 'size') {
    const regular = dish.variants.find((v) => v.name === REGULAR)
    variantId = regular && regular.is_available ? regular.id : null
  }

  const options: Record<number, number> = {}
  for (const g of dish.groups) {
    for (const o of g.options) {
      if (o.is_default && o.is_available && selectedCount(g, { options }) < g.max) options[o.id] = 1
    }
  }
  return { variantId, options, dining, note: '', quantity: 1 }
}

export function selectVariant(dish: Dish, sel: Selection, variantId: number): Selection {
  const v = dish.variants.find((x) => x.id === variantId)
  if (!v || !v.is_available) return sel
  return { ...sel, variantId }
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

/** A required one-of group (min 1, max 1, e.g. noodle type): chips in a 3-column grid. */
export function usesChips(group: DishGroup): boolean {
  return group.min === 1 && group.max === 1
}

export type Badge = { text: string; required: boolean }

export function groupBadge(group: DishGroup): Badge {
  if (group.min > 0) {
    return { text: group.min === group.max ? `ต้องเลือก ${group.min}` : `ต้องเลือก ${group.min}–${group.max}`, required: true }
  }
  return { text: group.max === 1 ? 'ไม่บังคับ' : `เลือกได้ไม่เกิน ${group.max}`, required: false }
}

/** "+10"; "ฟรี" for 0 in a vegetable group (ผัก...); nothing for 0 elsewhere. */
export function optionPriceText(group: DishGroup, option: OptionRow): string {
  if (option.price_delta > 0) return `+${option.price_delta}`
  return group.name.startsWith('ผัก') ? 'ฟรี' : ''
}

/** Number of different options chosen in the group (what min/max_select count). */
export function selectedCount(group: DishGroup, sel: Pick<Selection, 'options'>): number {
  return group.options.filter((o) => (sel.options[o.id] ?? 0) > 0).length
}

export function groupIsFull(group: DishGroup, sel: Pick<Selection, 'options'>): boolean {
  return selectedCount(group, sel) >= group.max
}

function findOption(dish: Dish, optionId: number): { group: DishGroup; option: OptionRow } | null {
  for (const group of dish.groups) {
    const option = group.options.find((o) => o.id === optionId)
    if (option) return { group, option }
  }
  return null
}

function withOption(sel: Selection, optionId: number, quantity: number): Selection {
  const options = { ...sel.options }
  if (quantity > 0) options[optionId] = quantity
  else delete options[optionId]
  return { ...sel, options }
}

/**
 * Chips: picks this option (the other one of the group is dropped; tapping
 * the picked one keeps it). Check boxes: on / off; a full group takes no
 * more. Sold-out options cannot be picked.
 */
export function toggleOption(dish: Dish, sel: Selection, optionId: number): Selection {
  const found = findOption(dish, optionId)
  if (!found) return sel
  const { group, option } = found
  const chosen = (sel.options[optionId] ?? 0) > 0

  if (usesChips(group)) {
    if (chosen || !option.is_available) return sel
    let next = sel
    for (const o of group.options) next = withOption(next, o.id, 0)
    return withOption(next, optionId, 1)
  }

  if (chosen) return withOption(sel, optionId, 0)
  if (!option.is_available || groupIsFull(group, sel)) return sel
  return withOption(sel, optionId, 1)
}

/** For options with max_quantity > 1 (ไก่ตุ๋นเพิ่ม): 0..max_quantity. */
export function setOptionQuantity(dish: Dish, sel: Selection, optionId: number, quantity: number): Selection {
  const found = findOption(dish, optionId)
  if (!found) return sel
  const { group, option } = found
  const q = Math.min(option.max_quantity, Math.max(0, Math.trunc(quantity)))
  const chosen = (sel.options[optionId] ?? 0) > 0
  if (q > 0 && !chosen && (!option.is_available || groupIsFull(group, sel))) return sel
  return withOption(sel, optionId, q)
}

// ---------------------------------------------------------------------------
// Groups shown together (owner's choice 3ก)
// ---------------------------------------------------------------------------

/**
 * Groups shown under one heading. Each group keeps its own min/max; only
 * the display is shared. Used only when EVERY named group is on the dish,
 * so a renamed group is simply shown on its own.
 */
export const MERGED_GROUPS: readonly { title: string; names: readonly string[] }[] = [
  { title: 'ไข่', names: ['ไข่', 'ไข่ต้ม'] },
]

/**
 * The heading a customer reads for a group, when it differs from the name
 * in the database. Display only: the data, and the copy kept in an order
 * (what the kitchen sees), keep the real name. Names not here are shown as
 * they are.
 */
export const GROUP_TITLES: Readonly<Record<string, string>> = {
  ผักก๋วยเตี๋ยว: 'ผัก',
  ผักข้าวไก่ตุ๋น: 'ผัก',
}

function titleOf(name: string): string {
  return Object.hasOwn(GROUP_TITLES, name) ? GROUP_TITLES[name] : name
}

export type DisplayBlock = { key: string; title: string; groups: DishGroup[] }

/** The heading shown for a block (GROUP_TITLES applied). */
export function shownTitle(block: DisplayBlock): string {
  return titleOf(block.title)
}

export function displayBlocks(groups: readonly DishGroup[]): DisplayBlock[] {
  const used = new Set<number>()
  const blocks: DisplayBlock[] = []
  for (const group of groups) {
    if (used.has(group.id)) continue
    const merge = MERGED_GROUPS.find((m) => m.names.includes(group.name))
    const members = merge
      ? merge.names.map((name) => groups.find((g) => g.name === name && !used.has(g.id)))
      : []
    if (merge && members.every((m) => m !== undefined)) {
      const list = members as DishGroup[]
      list.forEach((m) => used.add(m.id))
      blocks.push({ key: `m-${list.map((m) => m.id).join('-')}`, title: merge.title, groups: list })
    } else {
      used.add(group.id)
      blocks.push({ key: `g-${group.id}`, title: group.name, groups: [group] })
    }
  }
  return blocks
}

export function blockBadge(block: DisplayBlock): Badge {
  if (block.groups.length === 1) return groupBadge(block.groups[0])
  return block.groups.some((g) => g.min > 0)
    ? { text: 'ต้องเลือก', required: true }
    : { text: 'ไม่บังคับ', required: false }
}

// ---------------------------------------------------------------------------
// Complete?
// ---------------------------------------------------------------------------

export type Missing = { kind: 'variant'; label: string } | { kind: 'group'; groupId: number; label: string }

/** The first thing still to choose (variant first, then groups in page order), or null. */
export function firstMissing(dish: Dish, sel: Selection): Missing | null {
  if (sel.variantId === null) return { kind: 'variant', label: variantLabel(variantMode(dish.variants)) }
  for (const block of displayBlocks(dish.groups)) {
    for (const g of block.groups) {
      if (selectedCount(g, sel) < g.min) return { kind: 'group', groupId: g.id, label: titleOf(g.name) }
    }
  }
  return null
}

export function missingText(missing: Missing): string {
  return `เลือก${missing.label}ก่อน`
}

// ---------------------------------------------------------------------------
// Note
// ---------------------------------------------------------------------------

/** Length in code points, like Postgres char_length. */
export function noteLength(note: string): number {
  return Array.from(note).length
}

/** At most 100 code points (never cuts an emoji in half). */
export function clampNote(note: string): string {
  const chars = Array.from(note)
  return chars.length <= NOTE_MAX ? note : chars.slice(0, NOTE_MAX).join('')
}

/** Empty or only spaces -> no note. */
export function noteForOrder(note: string): string | null {
  const trimmed = note.trim()
  return trimmed === '' ? null : trimmed
}

// ---------------------------------------------------------------------------
// The order line
// ---------------------------------------------------------------------------

/** The place_order / price_cart line for this choice; null while incomplete. */
export function buildOrderLine(dish: Dish, sel: Selection): OrderLine | null {
  if (sel.variantId === null || firstMissing(dish, sel) !== null) return null
  return {
    item_id: dish.id,
    variant_id: sel.variantId,
    options: Object.entries(sel.options)
      .filter(([, q]) => q > 0)
      .map(([id, q]) => ({ option_id: Number(id), quantity: q }))
      .sort((a, b) => a.option_id - b.option_id),
    quantity: sel.quantity,
    dining: sel.dining,
    note: noteForOrder(clampNote(sel.note)),
  }
}

/** Names to keep with the cart line, in page order. */
export function lineDisplay(dish: Dish, sel: Selection): LineDisplay {
  const variant = dish.variants.find((v) => v.id === sel.variantId)
  const options: LineDisplay['options'] = []
  for (const block of displayBlocks(dish.groups)) {
    for (const g of block.groups) {
      for (const o of g.options) {
        const q = sel.options[o.id] ?? 0
        if (q > 0) options.push({ name: o.name, priceDelta: o.price_delta, quantity: q })
      }
    }
  }
  return {
    itemName: dish.name,
    variantName: variantMode(dish.variants) === 'single' || !variant ? null : variant.name,
    options,
  }
}

/** Edit: the choice a cart line was made from. */
export function selectionFromLine(line: OrderLine): Selection {
  const options: Record<number, number> = {}
  for (const o of line.options) options[o.option_id] = o.quantity
  return { variantId: line.variant_id, options, dining: line.dining, note: line.note ?? '', quantity: line.quantity }
}
