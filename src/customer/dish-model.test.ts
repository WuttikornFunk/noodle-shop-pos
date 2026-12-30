import { describe, expect, it } from 'vitest'
import {
  blockBadge,
  buildDishes,
  buildOrderLine,
  canOrderDish,
  clampNote,
  displayBlocks,
  firstMissing,
  groupBadge,
  groupIsFull,
  initialSelection,
  lineDisplay,
  MERGED_GROUPS,
  missingText,
  noteForOrder,
  noteLength,
  optionPriceText,
  selectionFromLine,
  selectVariant,
  setOptionQuantity,
  toggleOption,
  usesChips,
  variantHeading,
  variantMode,
  type Dish,
  type DishGroup,
  type OptionRow,
} from './dish-model'
import type { VariantRow } from './menu-model'

// T5.3b: the dish page (choose options). Pure functions: which choice is
// made already, what is still missing, how groups are shown. No money:
// option prices are only shown as read from options.price_delta.

function v(id: number, name: string, price: number, is_available = true, sort_order = id): VariantRow {
  return { id, item_id: 0, name, price, sort_order, is_available }
}

function o(id: number, group_id: number, name: string, price_delta = 0, over: Partial<OptionRow> = {}): OptionRow {
  return { id, group_id, name, price_delta, max_quantity: 1, is_default: false, sort_order: id, is_available: true, ...over }
}

function g(id: number, name: string, min: number, max: number, options: OptionRow[]): DishGroup {
  return { id, name, min, max, options }
}

const NOODLE_TYPE = g(8, 'เส้น', 1, 1, [o(81, 8, 'เส้นเล็ก'), o(82, 8, 'เส้นใหญ่'), o(83, 8, 'บะหมี่', 0, { is_available: false })])
const VEG = g(4, 'ผักก๋วยเตี๋ยว', 0, 3, [
  o(41, 4, 'คะน้า', 0, { is_default: true }),
  o(42, 4, 'ถั่วงอก', 0, { is_default: true }),
  o(43, 4, 'มะระ', 0, { is_default: true, is_available: false }),
])
const EXTRAS = g(9, 'ของเพิ่ม', 0, 2, [o(91, 9, 'น่อง', 15), o(92, 9, 'เลือด', 10), o(93, 9, 'ข้อ', 10)])
const BOILED_EGG = g(10, 'ไข่ต้ม', 0, 1, [o(101, 10, 'ไข่ต้ม', 10)])
const EGG = g(5, 'ไข่', 0, 2, [o(51, 5, 'ไข่ดาว', 10), o(52, 5, 'ไข่เจียว', 10)])
const SPECIAL = g(3, 'พิเศษ', 0, 1, [o(31, 3, 'พิเศษ', 10)])
const MORE_CHICKEN = g(6, 'ไก่ตุ๋นเพิ่ม', 0, 1, [o(61, 6, 'ไก่ตุ๋นเพิ่ม', 30, { max_quantity: 3 })])
const NO_ICE = g(7, 'แยกน้ำแข็ง', 0, 1, [o(71, 7, 'แยกน้ำแข็ง', 0)])

function dish(over: Partial<Dish>): Dish {
  return { id: 1, name: 'x', imageUrl: null, icon: 'bowl', available: true, variants: [], groups: [], ...over }
}

const NOODLE = dish({
  id: 1,
  name: 'ก๋วยเตี๋ยวไก่ตุ๋น',
  variants: [v(11, 'ธรรมดา', 50), v(12, 'พิเศษ', 60)],
  groups: [NOODLE_TYPE, VEG, EXTRAS, BOILED_EGG],
})
const KAPRAO = dish({
  id: 2,
  name: 'กะเพรา',
  icon: 'plate',
  variants: [v(21, 'หมูสับ', 60), v(22, 'หมูกรอบ', 70), v(23, 'ทะเล', 70, false)],
  groups: [SPECIAL, EGG, BOILED_EGG],
})
const CHICKEN_RICE = dish({
  id: 3,
  name: 'ข้าวไก่ตุ๋น',
  icon: 'plate',
  variants: [v(31, 'ธรรมดา', 50), v(32, 'พิเศษ', 65)],
  groups: [MORE_CHICKEN, EGG, BOILED_EGG],
})
const DRINK = dish({ id: 4, name: 'ชาไทย (แก้ว)', icon: 'glass', variants: [v(41, 'ราคาเดียว', 25)], groups: [NO_ICE] })

describe('variantMode / variantHeading', () => {
  it('one variant -> not shown, picked already', () => {
    expect(variantMode(DRINK.variants)).toBe('single')
    expect(variantHeading('single')).toBeNull()
    expect(initialSelection(DRINK).variantId).toBe(41)
  })

  it('ธรรมดา + พิเศษ -> "ขนาด", ธรรมดา picked already', () => {
    expect(variantMode(NOODLE.variants)).toBe('size')
    expect(variantHeading('size')).toBe('ขนาด')
    expect(initialSelection(NOODLE).variantId).toBe(11)
  })

  it('size: ธรรมดา sold out -> nothing picked', () => {
    const d = dish({ variants: [v(11, 'ธรรมดา', 50, false), v(12, 'พิเศษ', 60)] })
    expect(initialSelection(d).variantId).toBeNull()
  })

  it('other names (หมูสับ / หมูกรอบ / ทะเล) -> "เลือกแบบ", nothing picked (owner: choose the meat)', () => {
    expect(variantMode(KAPRAO.variants)).toBe('choose')
    expect(variantHeading('choose')).toBe('เลือกแบบ')
    expect(initialSelection(KAPRAO).variantId).toBeNull()
  })

  it('a sold-out variant cannot be picked', () => {
    const sel = initialSelection(KAPRAO)
    expect(selectVariant(KAPRAO, sel, 23).variantId).toBeNull()
    expect(selectVariant(KAPRAO, sel, 22).variantId).toBe(22)
  })
})

describe('initialSelection', () => {
  it('defaults: is_default options ticked (only those on sale), dine in, 1 dish, no note', () => {
    const sel = initialSelection(NOODLE)
    expect(sel.options).toEqual({ 41: 1, 42: 1 })
    expect(sel.dining).toBe('dine_in')
    expect(sel.quantity).toBe(1)
    expect(sel.note).toBe('')
  })

  it('a required one-of group (noodle type) has nothing picked (owner decision)', () => {
    const sel = initialSelection(NOODLE)
    expect(sel.options[81]).toBeUndefined()
    expect(sel.options[82]).toBeUndefined()
  })
})

describe('group look', () => {
  it('min 1 max 1 -> chips; anything else -> check boxes', () => {
    expect(usesChips(NOODLE_TYPE)).toBe(true)
    expect(usesChips(VEG)).toBe(false)
    expect(usesChips(SPECIAL)).toBe(false)
  })

  it('badges', () => {
    expect(groupBadge(NOODLE_TYPE)).toEqual({ text: 'ต้องเลือก 1', required: true })
    expect(groupBadge(SPECIAL)).toEqual({ text: 'ไม่บังคับ', required: false })
    expect(groupBadge(VEG)).toEqual({ text: 'เลือกได้ไม่เกิน 3', required: false })
    expect(groupBadge(g(99, 'x', 2, 3, []))).toEqual({ text: 'ต้องเลือก 2–3', required: true })
  })

  it('option price text: "+10"; "ฟรี" for 0 in a vegetable group; nothing for 0 elsewhere', () => {
    expect(optionPriceText(EXTRAS, EXTRAS.options[0])).toBe('+15')
    expect(optionPriceText(VEG, VEG.options[0])).toBe('ฟรี')
    expect(optionPriceText(NOODLE_TYPE, NOODLE_TYPE.options[0])).toBe('')
    expect(optionPriceText(NO_ICE, NO_ICE.options[0])).toBe('')
  })
})

describe('toggleOption', () => {
  it('chips: picking one replaces the other', () => {
    let sel = initialSelection(NOODLE)
    sel = toggleOption(NOODLE, sel, 81)
    sel = toggleOption(NOODLE, sel, 82)
    expect(sel.options[81]).toBeUndefined()
    expect(sel.options[82]).toBe(1)
  })

  it('chips: tapping the picked one keeps it (still one picked)', () => {
    let sel = toggleOption(NOODLE, initialSelection(NOODLE), 81)
    sel = toggleOption(NOODLE, sel, 81)
    expect(sel.options[81]).toBe(1)
  })

  it('check boxes: tap on, tap off', () => {
    let sel = initialSelection(NOODLE)
    sel = toggleOption(NOODLE, sel, 41)
    expect(sel.options[41]).toBeUndefined()
    sel = toggleOption(NOODLE, sel, 41)
    expect(sel.options[41]).toBe(1)
  })

  it('a full group takes no more; the rest are blocked', () => {
    let sel = initialSelection(NOODLE)
    sel = toggleOption(NOODLE, sel, 91)
    sel = toggleOption(NOODLE, sel, 92)
    expect(groupIsFull(EXTRAS, sel)).toBe(true)
    const after = toggleOption(NOODLE, sel, 93)
    expect(after.options[93]).toBeUndefined()
    expect(after).toEqual(sel)
  })

  it('a sold-out option cannot be ticked', () => {
    const sel = toggleOption(NOODLE, initialSelection(NOODLE), 83)
    expect(sel.options[83]).toBeUndefined()
  })
})

describe('setOptionQuantity (ไก่ตุ๋นเพิ่ม, max_quantity 3)', () => {
  it('0..max_quantity', () => {
    let sel = initialSelection(CHICKEN_RICE)
    sel = setOptionQuantity(CHICKEN_RICE, sel, 61, 2)
    expect(sel.options[61]).toBe(2)
    sel = setOptionQuantity(CHICKEN_RICE, sel, 61, 9)
    expect(sel.options[61]).toBe(3)
    sel = setOptionQuantity(CHICKEN_RICE, sel, 61, 0)
    expect(sel.options[61]).toBeUndefined()
  })
})

describe('firstMissing / missingText (nothing is sent to the server until complete)', () => {
  it('noodle without noodle type -> "เลือกเส้นก่อน"', () => {
    const missing = firstMissing(NOODLE, initialSelection(NOODLE))
    expect(missing).toEqual({ kind: 'group', groupId: 8, label: 'เส้น' })
    expect(missingText(missing!)).toBe('เลือกเส้นก่อน')
  })

  it('kaprao without meat -> "เลือกแบบก่อน" (the variant comes first)', () => {
    const missing = firstMissing(KAPRAO, initialSelection(KAPRAO))
    expect(missing).toEqual({ kind: 'variant', label: 'แบบ' })
    expect(missingText(missing!)).toBe('เลือกแบบก่อน')
  })

  it('size without a pick -> "เลือกขนาดก่อน"', () => {
    const d = dish({ variants: [v(11, 'ธรรมดา', 50, false), v(12, 'พิเศษ', 60)] })
    expect(missingText(firstMissing(d, initialSelection(d))!)).toBe('เลือกขนาดก่อน')
  })

  it('complete -> null', () => {
    expect(firstMissing(NOODLE, toggleOption(NOODLE, initialSelection(NOODLE), 81))).toBeNull()
    expect(firstMissing(DRINK, initialSelection(DRINK))).toBeNull()
  })
})

describe('egg groups shown together (owner\'s choice 3ก)', () => {
  it('the merge table names the two groups', () => {
    expect(MERGED_GROUPS).toEqual([{ title: 'ไข่', names: ['ไข่', 'ไข่ต้ม'] }])
  })

  it('ไข่ + ไข่ต้ม -> one block "ไข่" with both groups, where ไข่ was', () => {
    const blocks = displayBlocks(KAPRAO.groups)
    expect(blocks.map((b) => b.title)).toEqual(['พิเศษ', 'ไข่'])
    expect(blocks[1].groups.map((x) => x.id)).toEqual([5, 10])
    expect(blocks[1].groups.flatMap((x) => x.options.map((op) => op.name))).toEqual(['ไข่ดาว', 'ไข่เจียว', 'ไข่ต้ม'])
  })

  it('each group keeps its own limit inside the block', () => {
    const blocks = displayBlocks(KAPRAO.groups)
    expect(blocks[1].groups.map((x) => x.max)).toEqual([2, 1])
    expect(blockBadge(blocks[1])).toEqual({ text: 'ไม่บังคับ', required: false })
  })

  it('only ไข่ต้ม -> shown on its own as usual', () => {
    expect(displayBlocks(NOODLE.groups).map((b) => b.title)).toEqual(['เส้น', 'ผักก๋วยเตี๋ยว', 'ของเพิ่ม', 'ไข่ต้ม'])
  })

  it('renamed groups (e.g. "ไข่ทอด") -> no merge, nothing breaks', () => {
    const renamed = [{ ...EGG, name: 'ไข่ทอด' }, BOILED_EGG]
    const blocks = displayBlocks(renamed)
    expect(blocks.map((b) => b.title)).toEqual(['ไข่ทอด', 'ไข่ต้ม'])
    expect(blocks.every((b) => b.groups.length === 1)).toBe(true)
  })

  it('a block of one group uses that group\'s badge', () => {
    const [noodleBlock] = displayBlocks(NOODLE.groups)
    expect(blockBadge(noodleBlock)).toEqual(groupBadge(NOODLE_TYPE))
  })
})

describe('note', () => {
  it('counts code points like char_length', () => {
    expect(noteLength('ไม่ใส่ผัก')).toBe(9)
    expect(noteLength('🍜🍜')).toBe(2)
  })

  it('clampNote keeps at most 100 code points, never splits an emoji', () => {
    expect(noteLength(clampNote('ก'.repeat(150)))).toBe(100)
    const emoji = clampNote('🍜'.repeat(101))
    expect(noteLength(emoji)).toBe(100)
    expect(emoji).toBe('🍜'.repeat(100))
  })

  it('empty or only spaces -> no note (null); otherwise trimmed', () => {
    expect(noteForOrder('')).toBeNull()
    expect(noteForOrder('   \n ')).toBeNull()
    expect(noteForOrder('  ไม่ใส่ผัก ')).toBe('ไม่ใส่ผัก')
  })
})

describe('buildOrderLine: the place_order line for this dish', () => {
  it('SPEC 6.7: ข้าวไก่ตุ๋นพิเศษ + ไก่ตุ๋นเพิ่ม 2 + ไข่ดาว, takeaway, a note', () => {
    let sel = initialSelection(CHICKEN_RICE)
    sel = selectVariant(CHICKEN_RICE, sel, 32)
    sel = setOptionQuantity(CHICKEN_RICE, sel, 61, 2)
    sel = toggleOption(CHICKEN_RICE, sel, 51)
    sel = { ...sel, dining: 'takeaway', note: ' ไม่เผ็ด ', quantity: 2 }
    expect(buildOrderLine(CHICKEN_RICE, sel)).toEqual({
      item_id: 3,
      variant_id: 32,
      options: [
        { option_id: 51, quantity: 1 },
        { option_id: 61, quantity: 2 },
      ],
      quantity: 2,
      dining: 'takeaway',
      note: 'ไม่เผ็ด',
    })
  })

  it('incomplete -> null (nothing to send)', () => {
    expect(buildOrderLine(KAPRAO, initialSelection(KAPRAO))).toBeNull()
  })

  it('lineDisplay copies the names (no variant name for a one-price dish)', () => {
    let sel = selectVariant(CHICKEN_RICE, initialSelection(CHICKEN_RICE), 32)
    sel = setOptionQuantity(CHICKEN_RICE, sel, 61, 2)
    expect(lineDisplay(CHICKEN_RICE, sel)).toEqual({
      itemName: 'ข้าวไก่ตุ๋น',
      variantName: 'พิเศษ',
      options: [{ name: 'ไก่ตุ๋นเพิ่ม', priceDelta: 30, quantity: 2 }],
    })
    expect(lineDisplay(DRINK, initialSelection(DRINK)).variantName).toBeNull()
  })

  it('selectionFromLine (edit) gives back the same choices', () => {
    let sel = selectVariant(KAPRAO, initialSelection(KAPRAO), 22)
    sel = toggleOption(KAPRAO, sel, 101)
    sel = { ...sel, dining: 'takeaway', note: 'ไม่เผ็ด', quantity: 3 }
    const line = buildOrderLine(KAPRAO, sel)!
    expect(selectionFromLine(line)).toEqual(sel)
  })
})

describe('canOrderDish', () => {
  it('item on sale with a variant on sale', () => {
    expect(canOrderDish(NOODLE)).toBe(true)
    expect(canOrderDish({ ...NOODLE, available: false })).toBe(false)
    expect(canOrderDish({ ...NOODLE, variants: [v(11, 'ธรรมดา', 50, false)] })).toBe(false)
  })
})

describe('buildDishes (from the rows a customer can read)', () => {
  it('groups in link order, options in sort order, links to unknown groups dropped', () => {
    const dishes = buildDishes(
      [{ id: 1, name: 'ก๋วยเตี๋ยว', sort_order: 1 }],
      [{ id: 1, category_id: 1, name: 'ก๋วยเตี๋ยวไก่ตุ๋น', sort_order: 1, is_available: true, image_path: 'a.webp' }],
      [
        { id: 12, item_id: 1, name: 'พิเศษ', price: 60, sort_order: 2, is_available: true },
        { id: 11, item_id: 1, name: 'ธรรมดา', price: 50, sort_order: 1, is_available: true },
      ],
      [
        { id: 8, name: 'เส้น', min_select: 1, max_select: 1 },
        { id: 10, name: 'ไข่ต้ม', min_select: 0, max_select: 1 },
      ],
      [o(82, 8, 'เส้นใหญ่', 0, { sort_order: 2 }), o(81, 8, 'เส้นเล็ก', 0, { sort_order: 1 }), o(101, 10, 'ไข่ต้ม', 10)],
      [
        { item_id: 1, group_id: 10, sort_order: 4 },
        { item_id: 1, group_id: 8, sort_order: 1 },
        { item_id: 1, group_id: 77, sort_order: 2 },
      ],
    )
    const d = dishes.get(1)!
    expect(d).toMatchObject({ id: 1, name: 'ก๋วยเตี๋ยวไก่ตุ๋น', imageUrl: '/menu/a.webp', icon: 'bowl', available: true })
    expect(d.variants.map((x) => x.id)).toEqual([11, 12])
    expect(d.groups.map((x) => [x.id, x.min, x.max])).toEqual([
      [8, 1, 1],
      [10, 0, 1],
    ])
    expect(d.groups[0].options.map((x) => x.id)).toEqual([81, 82])
  })
})
