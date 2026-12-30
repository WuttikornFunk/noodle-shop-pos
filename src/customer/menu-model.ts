// T5.2: turns the menu rows a customer can read into what the menu page
// shows. Pure functions, no I/O.
//
// Money rule D3: prices are shown exactly as read from menu_variants.price.
// Nothing here adds, subtracts or multiplies a price; the only thing done is
// picking the lowest price for "เริ่ม ...". The dish total is always the
// database's price_line (T3.2), used from T5.3 on.

export type CategoryRow = { id: number; name: string; sort_order: number }

export type ItemRow = {
  id: number
  category_id: number
  name: string
  sort_order: number
  is_available: boolean
  image_path: string | null
}

export type VariantRow = {
  id: number
  item_id: number
  name: string
  price: number
  sort_order: number
  is_available: boolean
}

/** main = the price line on the card; badge = the small "พิเศษ ..." tag. */
export type PriceTag = { main: string; badge: string | null }

export type PlaceholderIcon = 'bowl' | 'plate' | 'glass'

export type MenuCard = {
  id: number
  name: string
  imageUrl: string | null
  icon: PlaceholderIcon
  soldOut: boolean
  /** null when sold out: no price is shown. */
  price: PriceTag | null
}

export type MenuSection = { id: number; name: string; cards: MenuCard[] }

/** The picture on a category's card: the first one in the category; null = none, use its icon. */
export function sectionImage(section: MenuSection): string | null {
  return section.cards.find((c) => c.imageUrl !== null)?.imageUrl ?? null
}

const REGULAR = 'ธรรมดา'
const SPECIAL = 'พิเศษ'

/** Same rule as the check constraint menu_items_image_path_format. */
const IMAGE_FILE = /^[a-z0-9-]+\.webp$/

export function priceTag(variants: readonly VariantRow[]): PriceTag | null {
  const onSale = variants.filter((v) => v.is_available)
  if (onSale.length === 0) return null

  if (onSale.length === 1) {
    return { main: `${onSale[0].price} บาท`, badge: null }
  }

  if (onSale.length === 2) {
    const regular = onSale.find((v) => v.name === REGULAR)
    const special = onSale.find((v) => v.name === SPECIAL)
    if (regular && special) {
      return { main: `${regular.price} บาท`, badge: `${SPECIAL} ${special.price}` }
    }
  }

  const lowest = Math.min(...onSale.map((v) => v.price))
  return { main: `เริ่ม ${lowest} บาท`, badge: null }
}

export function isSoldOut(item: ItemRow, variants: readonly VariantRow[]): boolean {
  return !item.is_available || !variants.some((v) => v.is_available)
}

export function placeholderIconFor(categoryName: string): PlaceholderIcon {
  switch (categoryName) {
    case 'ก๋วยเตี๋ยว':
    case 'เกาเหลา':
      return 'bowl'
    case 'เครื่องดื่ม':
      return 'glass'
    default:
      return 'plate'
  }
}

/** /menu/{file} for a bare .webp file name; anything else -> no photo. */
export function menuImageUrl(imagePath: string | null): string | null {
  if (imagePath === null || !IMAGE_FILE.test(imagePath)) return null
  return `/menu/${imagePath}`
}

function bySortOrder<T extends { sort_order: number; id: number }>(a: T, b: T): number {
  return a.sort_order - b.sort_order || a.id - b.id
}

export function buildMenu(
  categories: readonly CategoryRow[],
  items: readonly ItemRow[],
  variants: readonly VariantRow[],
): MenuSection[] {
  const variantsByItem = new Map<number, VariantRow[]>()
  for (const v of variants) {
    const list = variantsByItem.get(v.item_id)
    if (list) list.push(v)
    else variantsByItem.set(v.item_id, [v])
  }

  const sections: MenuSection[] = []
  for (const category of [...categories].sort(bySortOrder)) {
    const icon = placeholderIconFor(category.name)
    const cards = items
      .filter((i) => i.category_id === category.id)
      .sort(bySortOrder)
      .map((i): MenuCard => {
        const own = variantsByItem.get(i.id) ?? []
        const soldOut = isSoldOut(i, own)
        return {
          id: i.id,
          name: i.name,
          imageUrl: menuImageUrl(i.image_path),
          icon,
          soldOut,
          price: soldOut ? null : priceTag(own),
        }
      })
    if (cards.length > 0) sections.push({ id: category.id, name: category.name, cards })
  }
  return sections
}
