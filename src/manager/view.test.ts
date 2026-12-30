// T2.4 part 2: which rows the list shows, and when switching an option off
// needs a warning. All of it on the data already loaded.
import { describe, expect, it } from 'vitest'
import { menuAnswer } from './fixture'
import { parseManagerMenu } from './menu'
import { allVariantsClosed, leavesGroupShort, visibleRows } from './view'

const menu = () => parseManagerMenu(menuAnswer())!
const names = (v: ReturnType<typeof visibleRows>) => ({
  items: v.categories.flatMap((c) => c.items.map((i) => i.name)),
  options: v.groups.flatMap((g) => g.options.map((o) => o.name)),
})

describe('visibleRows', () => {
  it('a category chip shows its items only', () => {
    expect(names(visibleRows(menu(), { chip: 2, query: '', onlyClosed: false }))).toEqual({ items: ['ชาไทย'], options: [] })
  })

  it('the "ของเพิ่ม" chip shows the option groups only', () => {
    expect(names(visibleRows(menu(), { chip: 'extras', query: '', onlyClosed: false }))).toEqual({
      items: [],
      options: ['เส้นเล็ก', 'เส้นใหญ่'],
    })
  })

  it('a search looks through everything, whatever chip is chosen', () => {
    expect(names(visibleRows(menu(), { chip: 2, query: ' ก๋วยเตี๋ยว ', onlyClosed: false }))).toEqual({
      items: ['ก๋วยเตี๋ยวไก่'],
      options: [],
    })
    expect(names(visibleRows(menu(), { chip: 2, query: 'เส้นใหญ่', onlyClosed: false }))).toEqual({
      items: [],
      options: ['เส้นใหญ่'],
    })
  })

  it('"เฉพาะที่ปิด": items with something off, and the options that are off', () => {
    expect(names(visibleRows(menu(), { chip: 2, query: '', onlyClosed: true }))).toEqual({
      items: ['ก๋วยเตี๋ยวไก่'],
      options: ['เส้นใหญ่'],
    })
  })
})

describe('warnings', () => {
  const group = () => menu().optionGroups[0]

  it('the last open option of a required group', () => {
    expect(leavesGroupShort(group(), 50)).toBe(true)
  })

  it('not when the group is optional, or the option is already off', () => {
    expect(leavesGroupShort({ ...group(), minSelect: 0 }, 50)).toBe(false)
    expect(leavesGroupShort(group(), 51)).toBe(false)
  })

  it('not while another option stays open', () => {
    const g = group()
    const two = { ...g, options: g.options.map((o) => ({ ...o, isAvailable: true })) }
    expect(leavesGroupShort(two, 50)).toBe(false)
  })

  it('every variant off', () => {
    const item = menu().categories[0].items[0]
    expect(allVariantsClosed(item)).toBe(false)
    expect(allVariantsClosed({ ...item, variants: item.variants.map((v) => ({ ...v, isAvailable: false })) })).toBe(true)
  })
})
