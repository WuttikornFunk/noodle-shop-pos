import { describe, expect, it } from 'vitest'
import {
  displayBlocks,
  firstMissing,
  GROUP_TITLES,
  initialSelection,
  missingText,
  shownTitle,
  type Dish,
  type DishGroup,
} from './dish-model'

// T5.3b polish: the heading a customer reads for a group. One display table
// next to MERGED_GROUPS: "ผักก๋วยเตี๋ยว" / "ผักข้าวไก่ตุ๋น" read "ผัก".
// The database and the copy in an order keep the real name (the kitchen
// still sees it); names not in the table are shown as they are.

function g(id: number, name: string, min = 0, max = 1): DishGroup {
  return { id, name, min, max, options: [] }
}

describe('GROUP_TITLES / shownTitle', () => {
  it('the table', () => {
    expect(GROUP_TITLES).toEqual({ ผักก๋วยเตี๋ยว: 'ผัก', ผักข้าวไก่ตุ๋น: 'ผัก' })
  })

  it.each([
    ['ผักก๋วยเตี๋ยว', 'ผัก'],
    ['ผักข้าวไก่ตุ๋น', 'ผัก'],
    ['เส้น', 'เส้น'],
    ['ของเพิ่ม', 'ของเพิ่ม'],
    ['ผักใหม่', 'ผักใหม่'],
  ])('a block of group %s is headed %s', (name, title) => {
    const [block] = displayBlocks([g(1, name)])
    expect(shownTitle(block)).toBe(title)
  })

  it('the merged egg block keeps its own title', () => {
    const [block] = displayBlocks([g(5, 'ไข่', 0, 2), g(10, 'ไข่ต้ม')])
    expect(shownTitle(block)).toBe('ไข่')
  })

  it('the group data itself is unchanged (the order copy keeps the real name)', () => {
    const [block] = displayBlocks([g(4, 'ผักก๋วยเตี๋ยว', 0, 3)])
    expect(block.groups[0].name).toBe('ผักก๋วยเตี๋ยว')
  })

  it('"เลือก...ก่อน" uses the shown name too', () => {
    const dish: Dish = {
      id: 1,
      name: 'x',
      imageUrl: null,
      icon: 'bowl',
      available: true,
      variants: [{ id: 11, item_id: 1, name: 'ราคาเดียว', price: 10, sort_order: 1, is_available: true }],
      groups: [g(4, 'ผักก๋วยเตี๋ยว', 1, 3)],
    }
    expect(missingText(firstMissing(dish, initialSelection(dish))!)).toBe('เลือกผักก่อน')
  })
})
