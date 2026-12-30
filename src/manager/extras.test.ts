// "ของเพิ่ม": which box a group is in, and the order of the groups.
import { describe, expect, it } from 'vitest'
import { extraBoxes } from './extras'
import type { ManagerGroup } from './menu'

let id = 0
const group = (name: string, prices: number[], over: Partial<ManagerGroup> = {}): ManagerGroup => ({
  groupId: ++id,
  name,
  minSelect: 0,
  maxSelect: 1,
  needsConfirm: false,
  itemCount: 1,
  options: prices.map((priceDelta, i) => ({
    optionId: ++id,
    name: `${name} ${i + 1}`,
    priceDelta,
    isAvailable: true,
    needsConfirm: false,
    lastChange: null,
  })),
  ...over,
})
const shown = (groups: ManagerGroup[], all = groups) =>
  extraBoxes(groups, all).map((b) => [b.kind, b.groups.map((g) => g.name)])

describe('extraBoxes', () => {
  it('one option with a price puts the whole group with the paid ones', () => {
    const mixed = group('ผสม', [0, 10, 0])
    const [box] = extraBoxes([mixed], [mixed])
    expect(box.kind).toBe('paid')
    expect(box.groups[0].options.map((o) => o.priceDelta)).toEqual([0, 10, 0])
  })

  it('paid, then free, then what customers do not see, whatever its price', () => {
    const hidden = group('ซ่อน', [10], { needsConfirm: true })
    expect(shown([hidden, group('เส้น', [0]), group('ไข่', [10])])).toEqual([
      ['paid', ['ไข่']],
      ['free', ['เส้น']],
      ['hidden', ['ซ่อน']],
    ])
  })

  it('more options first; the same number keeps its order; a box without groups is not there', () => {
    expect(shown([group('ก', [10]), group('ข', [10, 10]), group('ค', [10]), group('ง', [10, 10])])).toEqual([
      ['paid', ['ข', 'ง', 'ก', 'ค']],
    ])
    expect(shown([])).toEqual([])
  })

  it('a search or a filter does not move a group: the box and the order are those of the whole group', () => {
    const big = group('ใหญ่', [0, 0, 10])
    const small = group('เล็ก', [10, 10])
    const found = { ...big, options: big.options.slice(0, 1) } // only a free one is left
    expect(shown([small, found], [small, big])).toEqual([['paid', ['ใหญ่', 'เล็ก']]])
  })

  it('does not change what it was given', () => {
    const groups = [group('ก', [10]), group('ข', [10, 10])]
    extraBoxes(groups, groups)
    expect(groups.map((g) => g.name)).toEqual(['ก', 'ข'])
  })
})
