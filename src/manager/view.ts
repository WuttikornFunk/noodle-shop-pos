// T2.4 part 2: which rows the list shows, and the warnings. Pure; all of it on
// the menu already loaded (the search never leaves the phone).

import type { ManagerCategory, ManagerGroup, ManagerItem, ManagerMenu } from './menu'

/** A category id, or "ของเพิ่ม" (the option groups). */
export type Chip = number | 'extras'

export type Filter = { chip: Chip; query: string; onlyClosed: boolean }

export type Rows = { categories: ManagerCategory[]; groups: ManagerGroup[] }

function hasClosed(item: ManagerItem): boolean {
  return !item.isAvailable || item.variants.some((v) => !v.isAvailable)
}

/**
 * The chip picks one section. A search or "เฉพาะที่ปิด" looks through every
 * section instead.
 */
export function visibleRows(menu: ManagerMenu, filter: Filter): Rows {
  const query = filter.query.trim().toLowerCase()
  const everywhere = query !== '' || filter.onlyClosed
  const matches = (name: string) => query === '' || name.toLowerCase().includes(query)

  const categories = menu.categories
    .filter((c) => everywhere || c.categoryId === filter.chip)
    .map((c) => ({ ...c, items: c.items.filter((i) => matches(i.name) && (!filter.onlyClosed || hasClosed(i))) }))
    .filter((c) => c.items.length > 0)

  const groups = menu.optionGroups
    .filter(() => everywhere || filter.chip === 'extras')
    .map((g) => ({
      ...g,
      // a group matching by its name shows all its options
      options: g.options.filter((o) => (matches(g.name) || matches(o.name)) && (!filter.onlyClosed || !o.isAvailable)),
    }))
    .filter((g) => g.options.length > 0)

  return { categories, groups }
}

export function allVariantsClosed(item: ManagerItem): boolean {
  return item.variants.length > 0 && item.variants.every((v) => !v.isAvailable)
}

/**
 * Would switching this option off leave a required group with fewer choices
 * than it needs (the dishes using it could not be ordered)? Rows customers
 * do not see (needs_confirm) are not choices.
 */
export function leavesGroupShort(group: ManagerGroup, optionId: number): boolean {
  const open = group.options.filter((o) => o.isAvailable && !o.needsConfirm)
  if (!open.some((o) => o.optionId === optionId)) return false
  return open.length - 1 < group.minSelect
}
