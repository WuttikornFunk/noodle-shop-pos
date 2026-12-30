// The charts of the overview, in HTML and CSS. Every figure in them is the
// database's; only the heights are worked out (report-view.ts). Each has a
// table that says the same in words.

import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { showDay } from './export-view'
import type { DayFigures, DayHour, Hour, MonthFigures } from './report'
import { allCostUnknown, barParts, hourRange, monthName, monthShort, showNumber } from './report-view'
import { OVERVIEW_TEXT as T } from './texts'

const grossText = (m: MonthFigures) => (allCostUnknown(m) ? T.noCost : T.baht(showNumber(m.grossProfit)))

function labelOf(m: MonthFigures): string {
  return T.monthLabel({
    name: monthName(m.month),
    sales: showNumber(m.sales),
    gross: grossText(m),
    cost: showNumber(m.knownCost),
    unknown: showNumber(m.salesUnknownCost),
  })
}

function Table({ head, rows }: { head: string[]; rows: { key: string | number; cells: ReactNode[] }[] }) {
  return (
    <details className="ov-details">
      <summary>{T.asTable}</summary>
      <div className="ov-table">
        <table>
          <thead>
            <tr>
              {head.map((h) => (
                <th key={h} scope="col">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ key, cells: [name, ...cells] }) => (
              <tr key={key}>
                <th scope="row">{name}</th>
                {cells.map((c, i) => (
                  <td key={head[i + 1]}>{c}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

/**
 * One stop for the Tab key; the arrows, Home and End go from bar to bar.
 * chosen: the month of the report; null in the report of a year, where a bar
 * opens its month. last: the months after it have not come.
 */
export function MonthsChart({
  months,
  chosen,
  last,
  onSelect,
}: {
  months: MonthFigures[]
  chosen: string | null
  last?: string
  onSelect: (month: string) => void
}) {
  const [at, setAt] = useState<string | null>(null)
  const row = useRef<HTMLDivElement>(null)
  const top = Math.max(...months.map((m) => m.sales))
  const toCome = (m: MonthFigures) => last !== undefined && m.month > last
  const here = months.filter((m) => !toCome(m))
  const stop = here.some((m) => m.month === chosen) ? chosen : here[here.length - 1].month
  const told = months.find((m) => m.month === at) ?? months.find((m) => m.month === stop)!

  function onKeyDown(e: KeyboardEvent) {
    const bars = [...(row.current?.querySelectorAll<HTMLButtonElement>('[data-month]:not(:disabled)') ?? [])]
    const i = bars.indexOf(e.target as HTMLButtonElement)
    const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: bars.length - 1 }[e.key]
    if (i < 0 || to === undefined) return
    e.preventDefault()
    bars[Math.min(Math.max(to, 0), bars.length - 1)].focus()
  }

  return (
    <>
      <ul className="ov-legend">
        <li className="ov-key ov-key--profit">{T.gross}</li>
        <li className="ov-key ov-key--cost">{T.cost}</li>
        <li className="ov-key ov-key--unknown">{T.noCost}</li>
      </ul>
      <div
        ref={row}
        className={chosen === null ? 'ov-months ov-months--year' : 'ov-months'}
        role="group"
        aria-label={chosen === null ? T.yearMonths : T.months}
        onKeyDown={onKeyDown}
        onPointerLeave={() => setAt(null)}
        onBlur={() => setAt(null)}
      >
        {months.map((m) => {
          const bar = barParts(m, top)
          return (
            <button
              key={m.month}
              type="button"
              className="ov-month"
              data-month={m.month}
              tabIndex={m.month === stop ? 0 : -1}
              aria-pressed={chosen === null ? undefined : m.month === chosen}
              aria-label={toCome(m) ? T.toCome(monthName(m.month)) : labelOf(m)}
              disabled={toCome(m)}
              onClick={() => onSelect(m.month)}
              onFocus={() => setAt(m.month)}
              onPointerEnter={() => setAt(m.month)}
            >
              <span className="ov-bar-top">{toCome(m) ? '–' : showNumber(m.sales)}</span>
              <span className="ov-plot">
                <span className="ov-bar" style={{ height: `${bar.height}%` }}>
                  {bar.parts.map(({ part, weight }) => (
                    <span key={part} className={`ov-part ov-part--${part}`} style={{ flexGrow: weight }} />
                  ))}
                </span>
              </span>
              <span className="ov-bar-name">{monthShort(m.month)}</span>
            </button>
          )
        })}
      </div>
      <p className="ov-told" data-part="month-text" aria-hidden="true">
        {labelOf(told)}
      </p>
      <Table
        head={[T.month, T.sales, T.gross, T.cost, T.noCost, ...(chosen === null ? [T.expenses, T.net] : [])]}
        rows={here.map((m) => ({
          key: m.month,
          cells: [
            monthName(m.month),
            showNumber(m.sales),
            allCostUnknown(m) ? T.noCost : showNumber(m.grossProfit),
            showNumber(m.knownCost),
            showNumber(m.salesUnknownCost),
            ...(chosen === null
              ? [
                  m.expenses === null ? T.notEntered : showNumber(m.expenses),
                  m.netProfit === null || allCostUnknown(m) ? T.netUnknown : showNumber(m.netProfit),
                ]
              : []),
          ],
        }))}
      />
    </>
  )
}

const pad = (n: number) => String(n).padStart(2, '0')
const hourName = (hour: number) => `${pad(hour)}:00–${pad(hour + 1)}:00`

export function HoursChart({ hours }: { hours: Hour[] }) {
  const shown = hourRange(hours)
  if (shown.length === 0) return <p className="ov-none">{T.noHours}</p>
  const best = shown.reduce((a, b) => (b.bills > a.bills ? b : a))
  return (
    <>
      <div className="ov-hours" role="img" aria-label={T.hoursLabel(hourName(best.hour), best.average)}>
        {shown.map((h) => (
          <span key={h.hour} className="ov-hour" title={`${hourName(h.hour)} ${h.average} ${T.perDay}`}>
            <span className="ov-bar-top">{h.average}</span>
            <span className="ov-plot">
              <span className="ov-bar" style={{ height: `${(h.bills / best.bills) * 100}%` }}>
                <span className={h.bills === best.bills ? 'ov-part ov-part--best' : 'ov-part ov-part--hour'} />
              </span>
            </span>
            <span className="ov-bar-name">{h.hour}</span>
          </span>
        ))}
      </div>
      <p className="ov-told" aria-hidden="true">
        {T.hoursLabel(hourName(best.hour), best.average)}
      </p>
      <Table
        head={[T.hour, T.perDay, T.bills]}
        rows={shown.map((h) => ({ key: h.hour, cells: [hourName(h.hour), h.average, showNumber(h.bills)] }))}
      />
    </>
  )
}

type SalesBar = { key: string | number; /** in full */ name: string; /** under the bar; '' where there is no room */ short: string; sales: number; bills: number }

/** Bars of sales, a picture; the highest is told in words, all are in the table. */
function SalesBars({ bars, head, told }: { bars: SalesBar[]; head: string; told: (best: SalesBar) => string }) {
  const best = bars.reduce((a, b) => (b.sales > a.sales ? b : a))
  return (
    <>
      <div className="ov-hours ov-hours--sales" role="img" aria-label={told(best)}>
        {bars.map((b) => (
          <span key={b.key} className="ov-hour" title={T.salesAndBills(b.name, showNumber(b.sales), showNumber(b.bills))}>
            <span className="ov-plot">
              <span className="ov-bar" style={{ height: `${best.sales > 0 ? (b.sales / best.sales) * 100 : 0}%` }}>
                <span className={b.sales === best.sales ? 'ov-part ov-part--best' : 'ov-part ov-part--hour'} />
              </span>
            </span>
            <span className="ov-bar-name">{b.short}</span>
          </span>
        ))}
      </div>
      <p className="ov-told" aria-hidden="true">
        {told(best)}
      </p>
      <Table head={[head, T.sales, T.bills]} rows={bars.map((b) => ({ key: b.key, cells: [b.name, showNumber(b.sales), showNumber(b.bills)] }))} />
    </>
  )
}

/** Every day of the month so far. The 1st, 5th, 10th, … have their number. */
export function DaysChart({ days }: { days: DayFigures[] }) {
  if (days.every((d) => d.bills === 0)) return <p className="ov-none">{T.noHours}</p>
  return (
    <SalesBars
      head={T.day}
      told={(b) => T.bestDay(b.name, showNumber(b.sales), showNumber(b.bills))}
      bars={days.map(({ date, sales, bills }) => {
        const n = Number(date.slice(8))
        return { key: date, name: showDay(date), short: n === 1 || n % 5 === 0 ? String(n) : '', sales, bills }
      })}
    />
  )
}

/** The hours of one day: what was sold, no average. */
export function DayHoursChart({ hours }: { hours: DayHour[] }) {
  const shown = hourRange(hours)
  if (shown.length === 0) return <p className="ov-none">{T.noHours}</p>
  return (
    <SalesBars
      head={T.hour}
      told={(b) => T.bestHour(b.name, showNumber(b.sales), showNumber(b.bills))}
      bars={shown.map(({ hour, sales, bills }) => ({ key: hour, name: hourName(hour), short: String(hour), sales, bills }))}
    />
  )
}
