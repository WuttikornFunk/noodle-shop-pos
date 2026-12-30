// T2.4 part 2: a small manager_get_menu answer for the unit tests (not seed data).

export const AT = '2026-12-11T09:30:00+07:00'

type Change = null | { by_name: string; at: string }
const never = null as Change

export function menuAnswer() {
  return {
    server_now: AT,
    categories: [
      {
        category_id: 1,
        name: 'ก๋วยเตี๋ยว',
        items: [
          {
            item_id: 10,
            name: 'ก๋วยเตี๋ยวไก่',
            is_available: true,
            needs_confirm: false,
            last_change: never,
            variants: [
              { variant_id: 100, name: 'ธรรมดา', price: 50, is_available: true, needs_confirm: false, last_change: never },
              { variant_id: 101, name: 'พิเศษ', price: 60, is_available: false, needs_confirm: false, last_change: { by_name: 'ผู้จัดการ 1', at: AT } as Change },
            ],
          },
        ],
      },
      {
        category_id: 2,
        name: 'เครื่องดื่ม',
        items: [
          {
            item_id: 20,
            name: 'ชาไทย',
            is_available: true,
            needs_confirm: false,
            last_change: never,
            variants: [{ variant_id: 200, name: 'ราคาเดียว', price: 25, is_available: true, needs_confirm: false, last_change: never }],
          },
        ],
      },
    ],
    option_groups: [
      {
        group_id: 5,
        name: 'เส้น',
        min_select: 1,
        max_select: 1,
        needs_confirm: false,
        item_count: 12,
        options: [
          { option_id: 50, name: 'เส้นเล็ก', price_delta: 0, is_available: true, needs_confirm: false, last_change: never },
          { option_id: 51, name: 'เส้นใหญ่', price_delta: 0, is_available: false, needs_confirm: false, last_change: never },
        ],
      },
    ],
  }
}
