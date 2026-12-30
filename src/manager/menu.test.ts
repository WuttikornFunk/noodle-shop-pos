// T2.4 part 2: the strict parsers of manager_get_menu and of the answers of
// manager_set_price / manager_set_available. Anything not exactly the shape
// of docs/design/manager-ui.md is a failure (null), never a crash.
import { describe, expect, it } from 'vitest'
import { AT, menuAnswer } from './fixture'
import { parseChangeAnswer, parseManagerMenu, type Change } from './menu'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = Record<string, any>

function broken(edit: (doc: Raw) => void): unknown {
  const doc: Raw = menuAnswer()
  edit(doc)
  return doc
}

const item = (d: Raw) => d.categories[0].items[0]
const variant = (d: Raw) => item(d).variants[0]
const group = (d: Raw) => d.option_groups[0]
const option = (d: Raw) => group(d).options[0]

describe('parseManagerMenu', () => {
  it('reads the whole answer', () => {
    const menu = parseManagerMenu(menuAnswer())
    expect(menu).not.toBeNull()
    expect(menu!.categories.map((c) => c.name)).toEqual(['ก๋วยเตี๋ยว', 'เครื่องดื่ม'])
    expect(menu!.categories[0].items[0].variants[1]).toEqual({
      variantId: 101,
      name: 'พิเศษ',
      price: 60,
      isAvailable: false,
      needsConfirm: false,
      lastChange: { byName: 'ผู้จัดการ 1', at: Date.parse(AT) },
    })
    expect(menu!.optionGroups[0]).toMatchObject({ groupId: 5, name: 'เส้น', minSelect: 1, maxSelect: 1, itemCount: 12 })
    expect(menu!.optionGroups[0].options[0]).toMatchObject({ optionId: 50, priceDelta: 0, isAvailable: true })
  })

  it('reads an empty menu', () => {
    expect(parseManagerMenu({ server_now: AT, categories: [], option_groups: [] })).not.toBeNull()
  })

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'ok'],
    ['an empty object', {}],
  ])('%s -> null', (_l, data) => {
    expect(parseManagerMenu(data)).toBeNull()
  })

  it.each<[string, (d: Raw) => void]>([
    ['top: a key missing', (d) => delete d.option_groups],
    ['top: a key too many', (d) => (d.extra = 1)],
    ['server_now not a time', (d) => (d.server_now = 'now')],
    ['categories not an array', (d) => (d.categories = {})],
    ['category: a key missing', (d) => delete d.categories[0].name],
    ['category: a key too many', (d) => (d.categories[0].sort_order = 1)],
    ['item: a key missing', (d) => delete item(d).needs_confirm],
    ['item: a key too many', (d) => (item(d).price = 1)],
    ['item: name empty', (d) => (item(d).name = ' ')],
    ['item: id as text', (d) => (item(d).item_id = '10')],
    ['item: is_available as text', (d) => (item(d).is_available = 'true')],
    ['variant: price missing', (d) => delete variant(d).price],
    ['variant: a key too many', (d) => (variant(d).sort_order = 1)],
    ['variant: decimal price', (d) => (variant(d).price = 50.5)],
    ['variant: negative price', (d) => (variant(d).price = -1)],
    ['variant: price as text', (d) => (variant(d).price = '50')],
    ['variant: price null', (d) => (variant(d).price = null)],
    ['last_change: no name', (d) => (variant(d).last_change = { at: AT })],
    ['last_change: an account id', (d) => (variant(d).last_change = { by_name: 'ก', at: AT, by_id: 'x' })],
    ['last_change: bad time', (d) => (variant(d).last_change = { by_name: 'ก', at: 'เมื่อวาน' })],
    ['group: item_count missing', (d) => delete group(d).item_count],
    ['group: negative item_count', (d) => (group(d).item_count = -1)],
    ['group: min_select decimal', (d) => (group(d).min_select = 0.5)],
    ['option: decimal price_delta', (d) => (option(d).price_delta = 1.5)],
    ['option: price_delta as text', (d) => (option(d).price_delta = '0')],
    ['option: a key too many', (d) => (option(d).max_quantity = 1)],
    ['two categories with one id', (d) => (d.categories[1].category_id = 1)],
    ['two items with one id', (d) => (d.categories[1].items[0].item_id = 10)],
    ['two variants with one id', (d) => (d.categories[1].items[0].variants[0].variant_id = 100)],
    ['two groups with one id', (d) => d.option_groups.push({ ...group(d), options: [] })],
    ['two options with one id', (d) => (group(d).options[1].option_id = 50)],
  ])('%s -> null', (_l, edit) => {
    expect(parseManagerMenu(broken(edit))).toBeNull()
  })
})

const price: Change = { type: 'price', kind: 'variant', id: 100, expected: 50, price: 55 }
const off: Change = { type: 'available', kind: 'item', id: 10, expected: true, available: false }
const priceAnswer = { kind: 'variant', id: 100, changed: true, price: 55, changed_at: AT }
const offAnswer = { kind: 'item', id: 10, changed: true, is_available: false, changed_at: AT }

describe('parseChangeAnswer', () => {
  it('reads a change', () => {
    expect(parseChangeAnswer(priceAnswer, price)).toEqual({ changed: true })
    expect(parseChangeAnswer(offAnswer, off)).toEqual({ changed: true })
  })

  it('changed false has changed_at null (it already had that value)', () => {
    expect(parseChangeAnswer({ ...priceAnswer, changed: false, changed_at: null }, price)).toEqual({ changed: false })
    expect(parseChangeAnswer({ ...offAnswer, changed: false, changed_at: null }, off)).toEqual({ changed: false })
  })

  it.each<[string, unknown, Change]>([
    ['null', null, price],
    ['an array', [priceAnswer], price],
    ['a key missing', { kind: 'variant', id: 100, changed: true, price: 55 }, price],
    ['a key too many', { ...priceAnswer, by_name: 'ก' }, price],
    ['changed true with changed_at null', { ...priceAnswer, changed_at: null }, price],
    ['changed false with a time', { ...priceAnswer, changed: false }, price],
    ['changed_at not a time', { ...priceAnswer, changed_at: 'x' }, price],
    ['changed not a boolean', { ...priceAnswer, changed: 1 }, price],
    ['another row', { ...priceAnswer, id: 101 }, price],
    ['another kind', { ...priceAnswer, kind: 'option' }, price],
    ['another price', { ...priceAnswer, price: 50 }, price],
    ['a decimal price', { ...priceAnswer, price: 55.5 }, price],
    ['price as text', { ...priceAnswer, price: '55' }, price],
    ['a price answer to a switch', priceAnswer, off],
    ['the other state', { ...offAnswer, is_available: true }, off],
  ])('%s -> null', (_l, data, change) => {
    expect(parseChangeAnswer(data, change)).toBeNull()
  })
})
