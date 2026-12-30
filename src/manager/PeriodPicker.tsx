// "วัน / เดือน / ปี" of the overview, and which one of them: ‹ › and, for a
// day, the phone's own calendar.

import { useState } from 'react'
import { MIN_DAY } from './export-view'
import { isDay } from './export/parse'
import type { Period } from './overview-controller'
import { periodName, shiftDay, shiftMonth, shiftYear } from './report-view'
import { OVERVIEW_TEXT as T } from './texts'

const PERIODS: Period[] = ['day', 'month', 'year']
const SHIFT = { day: shiftDay, month: shiftMonth, year: shiftYear }
/** How much of YYYY-MM-DD names a day, a month and a year. */
const LENGTH = { day: 10, month: 7, year: 4 }

export function PeriodSwitch({ period, onShow }: { period: Period; onShow: (period: Period) => void }) {
  return (
    <div className="ov-sorts" role="group" aria-label={T.period} data-at={PERIODS.indexOf(period)}>
      <span className="ov-sorts-slider" aria-hidden="true" />
      {PERIODS.map((p) => (
        <button key={p} type="button" data-period={p} aria-pressed={p === period} onClick={() => onShow(p)}>
          {T.periods[p]}
        </button>
      ))}
    </div>
  )
}

/** today: the database's; null until it said. */
export function PeriodPicker({ period, at, today, onSelect }: { period: Period; at: string; today: string | null; onSelect: (at: string) => void }) {
  // A date typed with the keyboard is wrong until its last digit: it stays in
  // the box, and is asked for once it is a day there can be a report of.
  const [typed, setTyped] = useState<string | null>(null)
  const first = MIN_DAY.slice(0, LENGTH[period])
  const last = today?.slice(0, LENGTH[period]) ?? at
  return (
    <div className="ov-picker">
      <button type="button" aria-label={T.previous[period]} disabled={at <= first} onClick={() => onSelect(SHIFT[period](at, -1))}>
        <span aria-hidden="true">‹</span>
      </button>
      <strong data-part={period} aria-live="polite">
        {periodName(period, at)}
      </strong>
      <button type="button" aria-label={T.next[period]} disabled={at >= last} onClick={() => onSelect(SHIFT[period](at, 1))}>
        <span aria-hidden="true">›</span>
      </button>
      {period === 'day' && (
        <input
          type="date"
          aria-label={T.pickDay}
          min={first}
          max={last}
          value={typed ?? at}
          onChange={(e) => {
            const day = e.target.value
            setTyped(day)
            if (isDay(day) && day >= first && day <= last) onSelect(day)
          }}
          onBlur={() => setTyped(null)}
        />
      )}
    </div>
  )
}
