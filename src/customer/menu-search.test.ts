import { describe, expect, it } from 'vitest'
import type { MenuCard, MenuSection } from './menu-model'
import { searchMenu } from './menu-search'

const card = (id: number, name: string, soldOut = false): MenuCard => ({
  id,
  name,
  imageUrl: null,
  icon: 'plate',
  soldOut,
  price: soldOut ? null : { main: '10 บาท', badge: null },
})

const SECTIONS: MenuSection[] = [
  { id: 1, name: 'ก๋วยเตี๋ยว', cards: [card(1, 'ก๋วยเตี๋ยวไก่ตุ๋น'), card(2, 'ก๋วยเตี๋ยวไก่ตุ๋นแห้ง')] },
  { id: 2, name: 'เครื่องดื่ม', cards: [card(3, 'น้ำลำไย', true), card(4, 'น้ำเปล่าขวด'), card(5, 'Pepsi')] },
  { id: 3, name: 'ข้าว', cards: [card(6, 'ข้าวไก่ตุ๋น')] },
]

const names = (query: string) => searchMenu(SECTIONS, query)?.map((f) => f.card.name)

describe('searchMenu: every category at once', () => {
  it('nothing typed, or only spaces -> not searching (null)', () => {
    expect(searchMenu(SECTIONS, '')).toBeNull()
    expect(searchMenu(SECTIONS, '  \u200b ')).toBeNull()
  })

  it('finds a part of the name in all categories, in menu order, with the category name', () => {
    expect(searchMenu(SECTIONS, 'ไก่ตุ๋น')?.map((f) => [f.card.name, f.category])).toEqual([
      ['ก๋วยเตี๋ยวไก่ตุ๋น', 'ก๋วยเตี๋ยว'],
      ['ก๋วยเตี๋ยวไก่ตุ๋นแห้ง', 'ก๋วยเตี๋ยว'],
      ['ข้าวไก่ตุ๋น', 'ข้าว'],
    ])
  })

  it('no match -> an empty list', () => {
    expect(searchMenu(SECTIONS, 'พิซซ่า')).toEqual([])
  })

  it('spaces and letter case do not matter', () => {
    expect(names(' ไก่ตุ๋น แห้ง ')).toEqual(['ก๋วยเตี๋ยวไก่ตุ๋นแห้ง'])
    expect(names('pEPSI')).toEqual(['Pepsi'])
  })

  it('a dish that is sold out is found too', () => {
    expect(names('ลำไย')).toEqual(['น้ำลำไย'])
  })

  // "ำ" is one character (U+0E33) or two (U+0E4D U+0E32); with a tone mark
  // the two-character form is typed in either order.
  it.each([
    ['one character', '\u0E19\u0E49\u0E33'],
    ['two characters, tone mark first', '\u0E19\u0E49\u0E4D\u0E32'],
    ['two characters, tone mark second', '\u0E19\u0E4D\u0E49\u0E32'],
  ])('"น้ำ" typed as %s', (_how, typed) => {
    expect(names(typed)).toEqual(['น้ำลำไย', 'น้ำเปล่าขวด'])
  })

  it('a name saved with the two-character "ำ" is found by the one-character one', () => {
    const sections: MenuSection[] = [{ id: 1, name: 'x', cards: [card(1, '\u0E25\u0E4D\u0E32\u0E44\u0E22')] }]
    expect(searchMenu(sections, '\u0E25\u0E33')).toHaveLength(1)
  })
})
