// The overview for a given answer (renderToString: no effects). The browser
// part is tests/e2e/look-manager.e2e.ts.
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { OverviewScreen, type Shown } from './OverviewPage'
import type { OverviewState } from './overview-controller'
import { parseDayReport, parseReport, parseYearReport } from './report'
import { dayAnswer, expensesAnswer, reportAnswer, yearAnswer } from './report-fixture'

vi.mock('../lib/supabase', () => ({ supabase: {} }))

function render(change: (raw: ReturnType<typeof reportAnswer>) => void = () => {}, state: Partial<OverviewState> = {}, online = true): string {
  const raw = reportAnswer()
  change(raw)
  const report = parseReport(raw)
  if (!report) throw new Error('fixture')
  return screen({ period: 'month', state: { at: report.month, report, loading: false, problem: null, ...state } }, online)
}
function screen(shown: Shown, online = true): string {
  return renderToString(
    <MemoryRouter>
      <OverviewScreen
        shown={shown}
        online={online}
        saving={false}
        notice={null}
        onShow={() => {}}
        onReload={() => {}}
        onSave={() => {}}
        onDismiss={() => {}}
      />
    </MemoryRouter>,
  ).replace(/<!-- -->/g, '')
}
function renderDay(change: (raw: ReturnType<typeof dayAnswer>) => void = () => {}): string {
  const raw = dayAnswer()
  change(raw)
  const report = parseDayReport(raw)
  if (!report) throw new Error('fixture')
  return screen({ period: 'day', state: { at: report.day, report, loading: false, problem: null } })
}
function renderYear(change: (raw: ReturnType<typeof yearAnswer>) => void = () => {}): string {
  const raw = yearAnswer()
  change(raw)
  const report = parseYearReport(raw)
  if (!report) throw new Error('fixture')
  return screen({ period: 'year', state: { at: report.year, report, loading: false, problem: null } })
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const net = (html: string) => text(/data-part="net"[\s\S]*?<\/div>/.exec(html)![0])
const FULL = { rent: 100, wages: 100, utilities: 100, other: 0 }

describe('what is compared', () => {
  it('a month that is not over: which days, on both sides', () => {
    const t = text(render())
    expect(t).toContain('1–29 ธ.ค. 2569')
    expect(t).toContain('เดือนนี้ยังไม่จบ')
    expect(t).toContain('เทียบกับ 1–29 พ.ย. 2569')
    expect(t).toContain('วันนี้ยังขายไม่จบ')
    expect(t).toContain('เพิ่มขึ้น 25%')
    expect(t).toContain('เทียบไม่ได้')
  })
})

describe('a month that is over', () => {
  it('says nothing about today', () => {
    expect(text(render((r) => (r.complete = true)))).not.toContain('วันนี้ยังขายไม่จบ')
  })
})

describe('not entered is not zero', () => {
  it('expenses missing: no net profit, and which ones', () => {
    const n = net(render())
    expect(n).toContain('ยังสรุปไม่ได้')
    expect(n).toContain('ยังไม่ใส่ค่าใช้จ่าย')
    expect(n).not.toMatch(/\d/)
  })

  it('a dish without a cost says so instead of a profit', () => {
    expect(text(render())).toContain('ยังไม่ใส่ต้นทุน')
  })

  it('no dish sold has a cost: no gross and no net profit, although the database adds up to 0', () => {
    const html = render((r) => {
      Object.assign(r, { known_cost: 0, sales_unknown_cost: 1000, gross_profit: 0, net_profit: -300 })
      r.expenses = { ...expensesAnswer(FULL, 300), last_change: null }
    })
    expect(net(html)).toContain('ยังไม่ใส่ต้นทุน')
    expect(net(html)).not.toContain('300')
  })
})

describe('net profit', () => {
  const withExpenses = (complete: boolean, value: number) =>
    render((r) => {
      r.complete = complete
      r.net_profit = value
      r.expenses = { ...expensesAnswer(FULL, 300), last_change: { by_name: 'ผู้จัดการ 1', at: '2026-12-02T10:00:00+07:00' } }
    })

  it('month not over: up to today, the whole month’s expenses are off already; not called a loss', () => {
    const n = net(withExpenses(false, -200))
    expect(n).toContain('กำไรสุทธิถึงวันนี้ หักค่าใช้จ่ายทั้งเดือนแล้ว')
    expect(n).toContain('−200 บาท')
    expect(n).not.toContain('ขาดทุน')
  })

  it('month over: profit or loss', () => {
    expect(net(withExpenses(true, 200))).toContain('กำไรสุทธิ')
    expect(net(withExpenses(true, 200))).not.toContain('ถึงวันนี้')
    expect(net(withExpenses(true, -200))).toContain('ขาดทุน')
  })
})

describe('the charts can be read without seeing them', () => {
  it('every month is a button with its figures, the chosen one marked', () => {
    const buttons = render().match(/<button[^>]*data-month[^>]*>/g) ?? []
    expect(buttons).toHaveLength(6)
    expect(buttons[4]).toContain('พฤศจิกายน 2569')
    expect(buttons[4]).toContain('ยอดขาย 2,000 บาท')
    expect(buttons[4]).toContain('ยังไม่ใส่ต้นทุน 300 บาท')
    expect(buttons.map((b) => /aria-pressed="(\w+)"/.exec(b)?.[1])).toEqual(['false', 'false', 'false', 'false', 'false', 'true'])
    // one stop for the Tab key, arrows inside
    expect(buttons.filter((b) => b.includes('tabindex="0"'))).toHaveLength(1)
  })

  it('all three charts have a table', () => {
    const html = render()
    expect(html.match(/<details/g)).toHaveLength(3)
    expect(text(html)).toContain('11:00–12:00')
  })
})

describe('states', () => {
  it('nothing sold: said, no zeros in charts of dishes', () => {
    const t = text(render((r) => Object.assign(r, { sales: 0, known_cost: 0, sales_unknown_cost: 0, gross_profit: 0, bills: 0, average_bill: null, items: [], categories: [], open_days: 0, hours: r.hours.map((h) => ({ ...h, bills: 0, average: 0 })) })))
    expect(t).toContain('ยังไม่มียอดขายในเดือนนี้')
    expect(t).not.toContain('NaN')
    // expenses can still be entered
    expect(t).toContain('ค่าเช่า')
  })

  it('loading, cannot connect, not allowed: no figures', () => {
    const none = { report: null, at: null }
    expect(text(render(undefined, { ...none, loading: true }))).toContain('กำลังโหลด…')
    expect(text(render(undefined, { ...none, problem: 'unsure' }))).toContain('ยังดึงข้อมูลไม่ได้')
    const refused = text(render(undefined, { problem: 'not_allowed' }))
    expect(refused).toContain('บัญชีนี้ไม่มีสิทธิ์แล้ว')
    expect(refused).not.toContain('1,000')
  })

  it('dropped: the figures stay with a warning, saving is off', () => {
    const html = render(undefined, {}, false)
    expect(text(html)).toContain('การเชื่อมต่อหลุด')
    expect(text(html)).toContain('1,000 บาท')
    expect(/<button[^>]*data-action="save-expenses"[^>]*>/.exec(html)![0]).toContain('disabled')
  })

  it('no next month after this one', () => {
    expect(/<button[^>]*aria-label="เดือนถัดไป"[^>]*>/.exec(render())![0]).toContain('disabled')
    expect(/<button[^>]*aria-label="เดือนก่อน"[^>]*>/.exec(render())![0]).not.toContain('disabled')
  })
})

describe('day, month or year', () => {
  const pressed = (html: string) => (html.match(/<button[^>]*data-period[^>]*>/g) ?? []).map((b) => /aria-pressed="(\w+)"/.exec(b)?.[1])
  const button = (html: string, name: string) => new RegExp(`<button[^>]*aria-label="${name}"[^>]*>`).exec(html)![0]

  it('the one on screen is marked; no permission: no choice', () => {
    expect(pressed(renderDay())).toEqual(['true', 'false', 'false'])
    expect(pressed(render())).toEqual(['false', 'true', 'false'])
    expect(pressed(renderYear())).toEqual(['false', 'false', 'true'])
    expect(pressed(render(undefined, { problem: 'not_allowed' }))).toEqual([])
  })

  it('it can still be chosen when nothing is loaded', () => {
    expect(pressed(screen({ period: 'year', state: { at: null, report: null, loading: false, problem: 'unsure' } }))).toHaveLength(3)
  })

  it('the month has its days, the best one in words', () => {
    const t = text(render())
    expect(t).toContain('ยอดขายแต่ละวัน')
    expect(t).toContain('วันที่ขายได้มากที่สุดคือ 10 ธ.ค. 2569 ยอดขาย 700 บาท 7 บิล')
  })

  it('a day: its hours, the day before, no expenses', () => {
    const html = renderDay()
    const t = text(html)
    expect(t).toContain('ยอดของวันที่ 29 ธ.ค. 2569')
    expect(t).toContain('วันนี้ยังไม่จบ')
    expect(t).toContain('เทียบกับ 28 ธ.ค. 2569 (ทั้งวันก่อน) วันนี้ยังขายไม่จบ')
    expect(t).toContain('เพิ่มขึ้น 25%')
    // the most sales, not the most bills
    expect(t).toContain('ช่วงที่ขายได้มากที่สุดคือ 13:00–14:00 ยอดขาย 600 บาท 3 บิล')
    expect(t).toContain('จานขายดี')
    expect(t).not.toContain('ค่าเช่า')
    expect(button(html, 'วันถัดไป')).toContain('disabled')
    expect(button(html, 'วันก่อน')).not.toContain('disabled')
    expect(html).toMatch(/<input[^>]*type="date"[^>]*max="2026-12-29"/)
  })

  it('a day that is over, with nothing sold', () => {
    const t = text(
      renderDay((r) =>
        Object.assign(r, { complete: true, sales: 0, known_cost: 0, sales_unknown_cost: 0, gross_profit: 0, bills: 0, average_bill: null, items: [], categories: [], hours: r.hours.map((h) => ({ ...h, bills: 0, sales: 0 })) }),
      ),
    )
    expect(t).toContain('ไม่มียอดขายในวันที่เลือก')
    expect(t).not.toContain('ยังไม่จบ')
    expect(t).not.toContain('NaN')
  })

  it('a year: twelve months, the same days of the year before, which expenses are missing', () => {
    const html = renderYear()
    const t = text(html)
    expect(html.match(/<button[^>]*data-month[^>]*>/g)).toHaveLength(12)
    expect(t).toContain('ยอดของวันที่ 1 ม.ค.–29 ธ.ค. 2569')
    expect(t).toContain('เทียบกับ 1 ม.ค.–29 ธ.ค. 2568 (ช่วงวันเดียวกันของปีก่อน)')
    expect(net(html)).toContain('ยังใส่ค่าใช้จ่ายไม่ครบ: ธ.ค.')
    expect(button(html, 'ปีถัดไป')).toContain('disabled')
  })

  it('a year: the months to come cannot be opened and have no figures', () => {
    const html = renderYear((r) => (r.to = '2026-11-29'))
    const december = html.match(/<button[^>]*data-month[^>]*>/g)![11]
    expect(december).toContain('ธันวาคม 2569 ยังไม่ถึง')
    expect(december).toContain('disabled')
    expect(html.match(/<button[^>]*data-month[^>]*tabindex="0"[^>]*>/g)).toHaveLength(1)
  })

  it('a year with all its expenses: the net profit of the database; a loss only when it is over', () => {
    const withNet = (complete: boolean, value: number) =>
      net(renderYear((r) => Object.assign(r, { complete, net_profit: value, months_missing_expenses: [] })))
    expect(withNet(false, -200)).toContain('กำไรสุทธิถึงวันนี้')
    expect(withNet(false, -200)).toContain('−200 บาท')
    expect(withNet(false, -200)).not.toContain('ขาดทุน')
    expect(withNet(true, -200)).toContain('ขาดทุน')
  })
})
