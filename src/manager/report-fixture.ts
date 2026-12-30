// Small answers of manager_report_day, _month and _year for the unit tests
// (invented figures).

const NOBODY = { rent: null, wages: null, utilities: null, other: null } as Record<string, number | null>

export function expensesAnswer(amounts: Record<string, number | null> = NOBODY, total: number | null = null) {
  const missing = Object.keys(NOBODY).filter((k) => amounts[k] === null)
  return { ...amounts, total, missing }
}

/** December 2026 up to the 29th: not over yet, no expenses entered. */
export function reportAnswer() {
  const month = (m: string, sales: number, gross: number, known: number, unknown: number) => ({
    month: m,
    complete: m !== '2026-12',
    sales,
    known_cost: known,
    sales_unknown_cost: unknown,
    gross_profit: gross,
    bills: sales === 0 ? 0 : 10,
    expenses: null as number | null,
    net_profit: null as number | null,
  })
  return {
    month: '2026-12',
    server_now: '2026-12-29T14:05:00+07:00',
    complete: false,
    from: '2026-12-01',
    to: '2026-12-29',
    sales: 1000,
    known_cost: 300,
    sales_unknown_cost: 200,
    gross_profit: 500,
    bills: 10,
    average_bill: 100 as number | null,
    paid_options_without_cost: 0,
    expenses: { ...expensesAnswer(), last_change: null as null | { by_name: string; at: string } },
    net_profit: null as number | null,
    previous_expenses: expensesAnswer({ rent: 12000, wages: 25000, utilities: 0, other: null }, 37000),
    compare: {
      month: '2026-11',
      from: '2026-11-01',
      to: '2026-11-29',
      sales: 800,
      gross_profit: 550,
      bills: 0,
      average_bill: null as number | null,
      sales_percent: 25 as number | null,
      gross_profit_percent: -9 as number | null,
      bills_percent: null as number | null,
      average_bill_percent: 0 as number | null,
    },
    days: Array.from({ length: 29 }, (_, i) => ({
      date: `2026-12-${String(i + 1).padStart(2, '0')}`,
      sales: i === 9 ? 700 : i === 28 ? 300 : 0,
      bills: i === 9 ? 7 : i === 28 ? 3 : 0,
    })),
    months: [
      month('2026-07', 0, 0, 0, 0),
      month('2026-08', 500, 200, 300, 0),
      month('2026-09', 500, 0, 0, 500),
      month('2026-10', 500, 200, 300, 0),
      month('2026-11', 2000, 900, 800, 300),
      month('2026-12', 1000, 500, 300, 200),
    ],
    items: [
      { item_id: 1 as number | null, name: 'จานขายดี', category_id: 7 as number | null, quantity: 9, sales: 450, sales_unknown_cost: 0, gross_profit: 200 as number | null, profit_per_piece: 22 as number | null },
      { item_id: 2, name: 'จานกำไรดี', category_id: 7, quantity: 5, sales: 350, sales_unknown_cost: 0, gross_profit: 300, profit_per_piece: 60 },
      { item_id: null, name: 'จานเก่า', category_id: null, quantity: 4, sales: 200, sales_unknown_cost: 200, gross_profit: null, profit_per_piece: null },
    ],
    categories: [
      { category_id: 7 as number | null, name: 'หมวดหนึ่ง' as string | null, quantity: 14, sales: 800, sales_unknown_cost: 0, gross_profit: 500 as number | null, share_percent: 80 as number | null },
      { category_id: null, name: null, quantity: 4, sales: 200, sales_unknown_cost: 200, gross_profit: null, share_percent: 20 },
    ],
    open_days: 5,
    hours: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      bills: hour === 11 ? 7 : hour === 13 ? 3 : 0,
      average: hour === 11 ? 1.4 : hour === 13 ? 0.6 : 0,
    })),
    items_without_cost: [{ item_id: 3, name: 'จานไม่มีทุน', variants: ['ธรรมดา'], sales_unknown_cost: 0 }],
    options_without_cost: [{ option_id: 5, group_name: 'ของเพิ่ม', name: 'ไข่', price: 10 }],
    slowest: [{ item_id: 3, name: 'จานไม่มีทุน', quantity: 0, sales: 0 }],
  }
}

const totals = {
  server_now: '2026-12-29T14:05:00+07:00',
  complete: false,
  sales: 1000,
  known_cost: 300,
  sales_unknown_cost: 200,
  gross_profit: 500,
  bills: 10,
  average_bill: 100 as number | null,
  paid_options_without_cost: 0,
}
const before = {
  sales: 800,
  gross_profit: 550,
  bills: 0,
  average_bill: null as number | null,
  sales_percent: 25 as number | null,
  gross_profit_percent: -9 as number | null,
  bills_percent: null as number | null,
  average_bill_percent: 0 as number | null,
}

/** 29 December 2026, at five past two. */
export function dayAnswer() {
  const { items, categories } = reportAnswer()
  return {
    ...totals,
    day: '2026-12-29',
    compare: { ...before, day: '2026-12-28' },
    hours: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      bills: hour === 11 ? 7 : hour === 13 ? 3 : 0,
      sales: hour === 11 ? 400 : hour === 13 ? 600 : 0,
    })),
    items,
    categories,
  }
}

/** 2026 up to 29 December: sales in November and December, no expenses in December. */
export function yearAnswer() {
  return {
    ...totals,
    year: 2026,
    from: '2026-01-01',
    to: '2026-12-29',
    expenses: 300 as number | null,
    months_missing_expenses: ['2026-12'],
    net_profit: null as number | null,
    compare: { ...before, year: 2025, from: '2025-01-01', to: '2025-12-29' },
    months: Array.from({ length: 12 }, (_, i) => ({
      month: `2026-${String(i + 1).padStart(2, '0')}`,
      complete: i < 11,
      sales: i === 10 ? 600 : i === 11 ? 400 : 0,
      known_cost: i === 10 ? 200 : i === 11 ? 100 : 0,
      sales_unknown_cost: i === 11 ? 200 : 0,
      gross_profit: i === 10 ? 400 : i === 11 ? 100 : 0,
      bills: i >= 10 ? 5 : 0,
      expenses: i === 10 ? 300 : (null as number | null),
      net_profit: i === 10 ? 100 : (null as number | null),
    })),
  }
}
