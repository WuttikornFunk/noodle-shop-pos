import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { OrderContext, type OrderContextValue } from './customer-context'
import { CustomerMenuScreen } from './CustomerMenuPage'
import { buildDishes } from './dish-model'
import { buildMenu, type CategoryRow, type ItemRow, type VariantRow } from './menu-model'

vi.mock('../lib/supabase', () => ({ supabase: {} }))

const CATEGORIES: CategoryRow[] = ['ก๋วยเตี๋ยว', 'ข้าว', 'เครื่องดื่ม'].map((name, i) => ({ id: i + 1, name, sort_order: i }))
const item = (id: number, category_id: number, name: string, image_path: string | null, is_available = true): ItemRow => ({
  id,
  category_id,
  name,
  sort_order: id,
  is_available,
  image_path,
})
const ITEMS: ItemRow[] = [
  item(1, 1, 'ก๋วยเตี๋ยวไก่ตุ๋น', 'soup.webp'),
  item(2, 2, 'ข้าวเปล่า', null),
  item(3, 3, 'ชาไทย', null, false),
  item(4, 3, 'น้ำเปล่าขวด', 'water.webp'),
  item(5, 3, 'น้ำลำไย', 'longan.webp'),
]
const VARIANTS: VariantRow[] = ITEMS.map((i) => ({
  id: i.id + 10,
  item_id: i.id,
  name: 'ราคาเดียว',
  price: 10,
  sort_order: 1,
  is_available: true,
}))

function render(over: Partial<OrderContextValue> = {}): string {
  const value = {
    session: {
      tableName: 'โต๊ะ 1',
      sections: buildMenu(CATEGORIES, ITEMS, VARIANTS),
      dishes: buildDishes(CATEGORIES, ITEMS, VARIANTS, [{ id: 1, name: 'แยกน้ำแข็ง', min_select: 0, max_select: 1 }], [], [
        { item_id: 1, group_id: 1, sort_order: 1 },
        { item_id: 5, group_id: 1, sort_order: 1 },
      ]),
    },
    cart: [],
    cartPrice: { status: 'idle' },
    menuScroll: { current: null },
    paths: { menu: '/m', item: (id: number) => `/item/${id}`, cart: '/c', bill: '/b' },
    header: { menu: () => null },
    defaultDining: 'dine_in',
    ...over,
  } as unknown as OrderContextValue
  return renderToString(
    <MemoryRouter>
      <OrderContext value={value}>
        <CustomerMenuScreen />
      </OrderContext>
    </MemoryRouter>,
  ).replace(/<!-- -->/g, '')
}

const card = (html: string, name: string) => html.split('<article').find((part) => part.includes(`>${name}</h3>`)) ?? ''

describe('the cards', () => {
  it('sold out: the badge, no link, no button, no price', () => {
    const tea = card(render(), 'ชาไทย')
    expect(tea).toContain('หมดแล้ววันนี้')
    expect(tea).not.toMatch(/<a |<button|10 บาท/)
  })

  it('one price and no group: a link to its page and a "+" button beside it', () => {
    const water = card(render(), 'น้ำเปล่าขวด')
    expect(water).toContain('href="/item/4"')
    expect(water).toContain('aria-label="เพิ่มน้ำเปล่าขวด"')
    expect(water.indexOf('</a>')).toBeLessThan(water.indexOf('<button'))
  })

  it('a dish with a group: the link only', () => {
    const longan = card(render(), 'น้ำลำไย')
    expect(longan).toContain('href="/item/5"')
    expect(longan).not.toContain('<button')
  })
})

describe('the categories', () => {
  it('a card for each: the first picture in it, else the drawn icon', () => {
    const tabs = render().split('class="cm-tab"').slice(1).map((t) => t.split('</button>')[0])
    expect(tabs).toHaveLength(3)
    expect(tabs[0]).toContain('/menu/soup.webp')
    expect(tabs[1]).toContain('<svg')
    expect(tabs[2]).toContain('/menu/water.webp')
    expect(tabs[0]).toContain('aria-current="true"')
  })

  it('pictures of a category two pages away are not asked for yet', () => {
    const html = render()
    expect(card(html, 'ก๋วยเตี๋ยวไก่ตุ๋น')).toContain('/menu/soup.webp')
    expect(html).not.toContain('/menu/longan.webp')
  })

  it('every category ends with the self-service line', () => {
    expect(render().match(/น้ำแข็ง ผักสด/g)).toHaveLength(3)
  })

  it('with a welcome: it is on top of the first category, which has no line at its end', () => {
    const header = { menu: () => null, cartSeat: () => null, welcome: <i>WELCOME</i> }
    const sections = render({ header }).split('<section').slice(1)
    expect(sections).toHaveLength(3)
    expect(sections[0]).toContain('WELCOME')
    expect(sections[0].indexOf('WELCOME')).toBeLessThan(sections[0].indexOf('<article'))
    expect(sections.map((s) => s.includes('cm-self-service'))).toEqual([false, true, true])
    expect(sections.slice(1).join('')).not.toContain('WELCOME')
  })
})

describe('coming back to the menu', () => {
  it('the category and the words typed are as they were left', () => {
    const html = render({ menuScroll: { current: { categoryId: 3, tops: {}, query: 'น้ำ', foundTop: 0 } } })
    expect(html).toContain('value="น้ำ"')
    expect(html).toContain('พบ 2 รายการ')
    const back = render({ menuScroll: { current: { categoryId: 3, tops: {}, query: '', foundTop: 0 } } })
    expect(back).toMatch(/data-cat="3"[^>]*aria-current="true"/)
    expect(back).toContain('/menu/longan.webp')
  })

  it('nothing found', () => {
    expect(render({ menuScroll: { current: { categoryId: 1, tops: {}, query: 'พิซซ่า', foundTop: 0 } } })).toContain(
      'ไม่พบเมนูนี้ ลองคำอื่น',
    )
  })
})
