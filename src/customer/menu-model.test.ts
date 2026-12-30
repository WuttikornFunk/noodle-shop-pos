import { describe, expect, it } from 'vitest'
import {
  buildMenu,
  isSoldOut,
  menuImageUrl,
  placeholderIconFor,
  priceTag,
  type CategoryRow,
  type ItemRow,
  type VariantRow,
} from './menu-model'

// T5.2 customer menu (read only). Prices are shown exactly as read from
// menu_variants.price: the page never adds, subtracts or multiplies a price
// (rule D3). The only thing it may do is pick the lowest price to show
// "เริ่ม ...". Prices in these fixtures are literals from the shop board
// (SPEC section 6), never computed.

let nextId = 1000
function variant(name: string, price: number, extra: Partial<VariantRow> = {}): VariantRow {
  nextId += 1
  return { id: nextId, item_id: 1, name, price, sort_order: 0, is_available: true, ...extra }
}

function item(extra: Partial<ItemRow> = {}): ItemRow {
  return {
    id: 1,
    category_id: 1,
    name: 'ก๋วยเตี๋ยวไก่ตุ๋น',
    sort_order: 1,
    is_available: true,
    image_path: null,
    ...extra,
  }
}

describe('priceTag: the price on a menu card', () => {
  it('one variant -> "{price} บาท", no badge', () => {
    expect(priceTag([variant('ราคาเดียว', 25)])).toEqual({ main: '25 บาท', badge: null })
  })

  it('ธรรมดา + พิเศษ -> the ธรรมดา price, and a "พิเศษ {price}" badge', () => {
    expect(priceTag([variant('ธรรมดา', 50), variant('พิเศษ', 60)])).toEqual({
      main: '50 บาท',
      badge: 'พิเศษ 60',
    })
  })

  it('ธรรมดา + พิเศษ in any order', () => {
    expect(priceTag([variant('พิเศษ', 65), variant('ธรรมดา', 55)])).toEqual({
      main: '55 บาท',
      badge: 'พิเศษ 65',
    })
  })

  it('any other set -> "เริ่ม {lowest} บาท"', () => {
    const tag = priceTag([
      variant('หมูกรอบ', 70),
      variant('หมูสับ', 60),
      variant('ทะเล', 70),
      variant('ตับ', 60),
    ])
    expect(tag).toEqual({ main: 'เริ่ม 60 บาท', badge: null })
  })

  it('two variants that are not ธรรมดา/พิเศษ -> "เริ่ม"', () => {
    expect(priceTag([variant('ทะเล', 70), variant('ตับ', 60)])).toEqual({
      main: 'เริ่ม 60 บาท',
      badge: null,
    })
  })

  it('ธรรมดา + พิเศษ + a third variant -> "เริ่ม"', () => {
    expect(priceTag([variant('ธรรมดา', 50), variant('พิเศษ', 60), variant('จัมโบ้', 80)])).toEqual({
      main: 'เริ่ม 50 บาท',
      badge: null,
    })
  })

  it('counts only variants on sale: พิเศษ sold out -> single price', () => {
    expect(
      priceTag([variant('ธรรมดา', 50), variant('พิเศษ', 60, { is_available: false })]),
    ).toEqual({ main: '50 บาท', badge: null })
  })

  it('counts only variants on sale: the cheapest is sold out -> "เริ่ม" the next one', () => {
    expect(
      priceTag([variant('หมูสับ', 60, { is_available: false }), variant('ทะเล', 70), variant('หมูกรอบ', 70)]),
    ).toEqual({ main: 'เริ่ม 70 บาท', badge: null })
  })

  it('nothing on sale -> null (no price shown)', () => {
    expect(priceTag([variant('ธรรมดา', 50, { is_available: false })])).toBeNull()
    expect(priceTag([])).toBeNull()
  })

  it('shows 0 as it is', () => {
    expect(priceTag([variant('ราคาเดียว', 0)])).toEqual({ main: '0 บาท', badge: null })
  })
})

describe('isSoldOut', () => {
  it('available item with a variant on sale -> on sale', () => {
    expect(isSoldOut(item(), [variant('ธรรมดา', 50)])).toBe(false)
  })

  it('menu_items.is_available = false -> sold out, even with variants on sale', () => {
    expect(isSoldOut(item({ is_available: false }), [variant('ธรรมดา', 50)])).toBe(true)
  })

  it('every variant switched off -> sold out', () => {
    expect(
      isSoldOut(item(), [
        variant('ธรรมดา', 50, { is_available: false }),
        variant('พิเศษ', 60, { is_available: false }),
      ]),
    ).toBe(true)
  })

  it('no variant rows at all -> sold out', () => {
    expect(isSoldOut(item(), [])).toBe(true)
  })
})

describe('placeholderIconFor: line icon when a dish has no photo', () => {
  it.each([
    ['ก๋วยเตี๋ยว', 'bowl'],
    ['เกาเหลา', 'bowl'],
    ['ข้าว', 'plate'],
    ['อาหารตามสั่ง', 'plate'],
    ['เครื่องดื่ม', 'glass'],
    ['หมวดใหม่ที่ยังไม่รู้จัก', 'plate'],
  ] as const)('%s -> %s', (category, icon) => {
    expect(placeholderIconFor(category)).toBe(icon)
  })
})

describe('menuImageUrl', () => {
  it('a bare file name -> /menu/{name}', () => {
    expect(menuImageUrl('kaprao.webp')).toBe('/menu/kaprao.webp')
  })

  it('null -> no photo', () => {
    expect(menuImageUrl(null)).toBeNull()
  })

  it.each(['../x.webp', 'https://x/y.webp', '//x/y.webp', 'a.png', 'A.webp', '', 'a b.webp'])(
    'anything but a bare lower-case .webp name (%j) -> no photo',
    (value) => {
      expect(menuImageUrl(value)).toBeNull()
    },
  )
})

describe('buildMenu: group by category, in sort_order', () => {
  const categories: CategoryRow[] = [
    { id: 4, name: 'เครื่องดื่ม', sort_order: 4 },
    { id: 1, name: 'ก๋วยเตี๋ยว', sort_order: 1 },
    { id: 9, name: 'หมวดว่าง', sort_order: 2 },
    { id: 3, name: 'ข้าว', sort_order: 3 },
  ]
  const items: ItemRow[] = [
    item({ id: 12, category_id: 1, name: 'ก๋วยเตี๋ยวไก่ฉีก', sort_order: 2 }),
    item({ id: 11, category_id: 1, name: 'ก๋วยเตี๋ยวไก่ตุ๋น', sort_order: 1, image_path: 'noodle-soup.webp' }),
    item({ id: 41, category_id: 4, name: 'ชาไทย', sort_order: 2, is_available: false }),
    item({ id: 40, category_id: 4, name: 'น้ำลำไย', sort_order: 1 }),
    item({ id: 31, category_id: 3, name: 'ข้าวเปล่า', sort_order: 2 }),
    // same sort_order: ties broken by id
    item({ id: 30, category_id: 3, name: 'ข้าวไก่ตุ๋น', sort_order: 2 }),
  ]
  const variants: VariantRow[] = [
    variant('ธรรมดา', 50, { item_id: 11, sort_order: 1 }),
    variant('พิเศษ', 60, { item_id: 11, sort_order: 2 }),
    variant('ธรรมดา', 50, { item_id: 12, sort_order: 1, is_available: false }),
    variant('พิเศษ', 60, { item_id: 12, sort_order: 2, is_available: false }),
    variant('ราคาเดียว', 25, { item_id: 40 }),
    variant('ราคาเดียว', 25, { item_id: 41 }),
    variant('ราคาเดียว', 10, { item_id: 31 }),
    variant('ธรรมดา', 50, { item_id: 30 }),
    variant('พิเศษ', 65, { item_id: 30 }),
    // a variant whose item is not in the list (hidden): ignored
    variant('ธรรมดา', 99, { item_id: 777 }),
  ]

  const menu = buildMenu(categories, items, variants)

  it('categories in sort_order; a category with no items is left out', () => {
    expect(menu.map((s) => s.name)).toEqual(['ก๋วยเตี๋ยว', 'ข้าว', 'เครื่องดื่ม'])
  })

  it('items in sort_order, then id', () => {
    expect(menu.map((s) => s.cards.map((c) => c.name))).toEqual([
      ['ก๋วยเตี๋ยวไก่ตุ๋น', 'ก๋วยเตี๋ยวไก่ฉีก'],
      ['ข้าวไก่ตุ๋น', 'ข้าวเปล่า'],
      ['น้ำลำไย', 'ชาไทย'],
    ])
  })

  it('a card carries its price tag, photo URL and placeholder icon', () => {
    expect(menu[0].cards[0]).toEqual({
      id: 11,
      name: 'ก๋วยเตี๋ยวไก่ตุ๋น',
      imageUrl: '/menu/noodle-soup.webp',
      icon: 'bowl',
      soldOut: false,
      price: { main: '50 บาท', badge: 'พิเศษ 60' },
    })
    expect(menu[2].cards[0]).toMatchObject({ imageUrl: null, icon: 'glass', price: { main: '25 บาท' } })
  })

  it('sold out (item off, or no variant on sale) is still listed, with no price', () => {
    expect(menu[0].cards[1]).toMatchObject({ name: 'ก๋วยเตี๋ยวไก่ฉีก', soldOut: true, price: null })
    expect(menu[2].cards[1]).toMatchObject({ name: 'ชาไทย', soldOut: true, price: null })
  })

  it('a category whose items are all sold out is still shown', () => {
    const allOff = buildMenu(
      [{ id: 1, name: 'ก๋วยเตี๋ยว', sort_order: 1 }],
      [item({ id: 1, is_available: false })],
      [variant('ธรรมดา', 50, { item_id: 1 })],
    )
    expect(allOff).toHaveLength(1)
    expect(allOff[0].cards[0].soldOut).toBe(true)
  })

  it('does not change the input arrays', () => {
    const copy = structuredClone(items)
    buildMenu(categories, items, variants)
    expect(items).toEqual(copy)
  })
})
