// /manager: the overview of one day, month or year (manager only, StaffPage
// checks). Loaded lazily, so none of it is in the customer's bundle. Data only
// through manager_report_day, _month, _year and manager_set_expenses; every
// amount and percent is shown as the database sent it (D3). Design:
// docs/design/manager-ui.md 6.

import { useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { SHOP_MASCOT } from '../brand'
import { MANAGER_MENU } from '../pages/paths'
import { useWide } from '../waiter/use-wide'
import { DayHoursChart, DaysChart, HoursChart, MonthsChart } from './charts'
import { DishPicture } from './DishPicture'
import type { ExpensesChange } from './expenses'
import { ExpensesCard, type Draft } from './ExpensesCard'
import { thaiDay } from './export-view'
import { ManagerHead } from './ManagerHead'
import { NoticeBar } from './NoticeBar'
import { atOf, overviewView, type AnyReport, type OverviewState, type OverviewView, type Period } from './overview-controller'
import { PeriodPicker, PeriodSwitch } from './PeriodPicker'
import { NO_PICTURES, usePictures, type Pictures } from './pictures'
import type { DayReport, Percents, Report, SoldCategory, SoldItem, Totals, YearReport } from './report'
import { allCostUnknown, compareText, dayRange, periodName, showNumber, sortItems, valueOf, yearRange, type SortBy } from './report-view'
import type { Notice } from './save'
import { OVERVIEW_TEXT as T } from './texts'
import { useOverview } from './use-overview'
import { YearNet } from './YearNet'
import '../waiter/waiter.css'
import './manager.css'
import './overview.css'

const TOP = 6
const SORTS: SortBy[] = ['quantity', 'sales', 'profit']
const CLOCK = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' })

function Banner({ items, empty }: { items: SoldItem[]; empty: string }) {
  const best = sortItems(items, 'quantity')[0]
  const richest = sortItems(items, 'profit')[0]
  return (
    <div className="ov-banner">
      <span className="ov-banner-shapes" aria-hidden="true" />
      <img src={SHOP_MASCOT} alt="" width={132} height={132} />
      {best ? (
        <p>
          <strong>{T.best(best.name, showNumber(best.quantity))}</strong>
          {richest.grossProfit !== null && richest.grossProfit > 0 && (
            <span>{richest === best ? T.richestSame : T.richest(richest.name, showNumber(richest.grossProfit))}</span>
          )}
        </p>
      ) : (
        <p>
          <strong>{empty}</strong>
          <span>{T.emptyHint}</span>
        </p>
      )}
    </div>
  )
}

function Kpi({ name, value, percent, note }: { name: string; value: string; percent: number | null; note?: string | false }) {
  const { text, tone } = compareText(percent)
  return (
    <div className="ov-kpi">
      <span>{name}</span>
      <strong>{value}</strong>
      <span className={`ov-change ov-change--${tone}`}>{text}</span>
      {note && <span className="ov-hint">{note}</span>}
    </div>
  )
}

function Kpis({ report }: { report: Totals & { compare: Percents } }) {
  const { compare } = report
  const noCost = allCostUnknown(report)
  return (
    <div className="ov-kpis" data-part="kpis">
      <Kpi name={T.sales} value={T.baht(showNumber(report.sales))} percent={compare.salesPercent} />
      <Kpi
        name={T.gross}
        value={noCost ? T.noCost : T.baht(showNumber(report.grossProfit))}
        percent={noCost ? null : compare.grossProfitPercent}
        note={!noCost && report.salesUnknownCost > 0 && T.grossWithout(showNumber(report.salesUnknownCost))}
      />
      <Kpi name={T.bills} value={T.billCount(showNumber(report.bills))} percent={compare.billsPercent} />
      <Kpi
        name={T.averageBill}
        value={report.averageBill === null ? '–' : T.baht(showNumber(report.averageBill))}
        percent={compare.averageBillPercent}
      />
    </div>
  )
}

type DishProps = { item: SoldItem; no: number; by: SortBy; best: number; pictures: Pictures }

function Track({ item, by, best }: Pick<DishProps, 'item' | 'by' | 'best'>) {
  const value = Math.max(0, valueOf(item, by) ?? 0)
  return (
    <span className="ov-track" aria-hidden="true">
      <span style={{ width: `${best > 0 ? (value / best) * 100 : 0}%` }} />
    </span>
  )
}

function Dish({ item, no, by, best, pictures }: DishProps) {
  return (
    <li className="ov-dish">
      <span className={no <= 3 ? 'ov-no ov-no--top' : 'ov-no'}>{no}</span>
      <DishPicture id={item.itemId} pictures={pictures} size={56} />
      <strong className="ov-dish-name">{item.name}</strong>
      <Track item={item} by={by} best={best} />
      <span className="ov-cell">
        <span className="ov-cell-name">{T.sold}</span> {T.pieces(showNumber(item.quantity))}
      </span>
      <span className="ov-cell">
        <span className="ov-cell-name">{T.sales}</span> {showNumber(item.sales)}
      </span>
      <span className="ov-cell">
        <span className="ov-cell-name">{T.profit}</span>{' '}
        {item.grossProfit === null ? <span className="ov-missing">{T.noCost}</span> : <b>{showNumber(item.grossProfit)}</b>}
        {item.grossProfit !== null && item.salesUnknownCost > 0 && (
          <span className="ov-hint">{T.partProfit(showNumber(item.salesUnknownCost))}</span>
        )}
      </span>
      <span className="ov-cell">
        <span className="ov-cell-name">{T.perPiece}</span> {item.profitPerPiece === null ? '–' : T.baht(showNumber(item.profitPerPiece))}
      </span>
    </li>
  )
}

/** The same figures on a narrow screen: two lines beside the picture, the profit on the right. */
function SmallDish({ item, no, by, best, pictures }: DishProps) {
  return (
    <li className="ov-dish ov-dish--small">
      <DishPicture id={item.itemId} pictures={pictures} size={54} />
      <div className="ov-dish-text">
        <strong className="ov-dish-name">
          {no}. {item.name}
        </strong>
        <span>{T.dishLine(showNumber(item.quantity), showNumber(item.sales))}</span>
        <Track item={item} by={by} best={best} />
      </div>
      <div className="ov-dish-profit">
        {item.grossProfit === null ? (
          <span className="ov-missing">{T.noCost}</span>
        ) : (
          <>
            <span>{T.profit}</span>
            <b>{showNumber(item.grossProfit)}</b>
          </>
        )}
        {item.profitPerPiece !== null && <span className="ov-hint">{T.eachPiece(showNumber(item.profitPerPiece))}</span>}
      </div>
      {item.grossProfit !== null && item.salesUnknownCost > 0 && (
        <span className="ov-hint ov-dish-part">{T.partProfit(showNumber(item.salesUnknownCost))}</span>
      )}
    </li>
  )
}

function BestSellers({ items, pictures, wide }: { items: SoldItem[]; pictures: Pictures; wide: boolean }) {
  const Row = wide ? Dish : SmallDish
  const [by, setBy] = useState<SortBy>('quantity')
  const [all, setAll] = useState(false)
  const sorted = sortItems(items, by)
  const best = valueOf(sorted[0], by) ?? 0
  return (
    <section className="ov-card" aria-labelledby="ov-dishes-title">
      <div className="ov-card-head">
        <h2 id="ov-dishes-title">{T.bestSellers}</h2>
        <div className="ov-sorts" role="group" aria-label={T.sortBy} data-at={SORTS.indexOf(by)}>
          <span className="ov-sorts-slider" aria-hidden="true" />
          {SORTS.map((s) => (
            <button key={s} type="button" aria-pressed={s === by} onClick={() => setBy(s)}>
              {T.sorts[s]}
            </button>
          ))}
        </div>
      </div>
      {wide && (
        <div className="ov-dish ov-dish-head" aria-hidden="true">
          <span className="ov-dish-name">{T.dish}</span>
          {[T.sold, T.sales, T.profit, T.perPiece].map((h) => (
            <span key={h} className="ov-cell">
              {h}
            </span>
          ))}
        </div>
      )}
      <ol className="ov-dishes">
        {(all ? sorted : sorted.slice(0, TOP)).map((item, i) => (
          <Row key={item.itemId ?? `-${item.name}`} item={item} no={i + 1} by={by} best={best} pictures={pictures} />
        ))}
      </ol>
      {items.length > TOP && (
        <button type="button" className="wt-btn ov-more" onClick={() => setAll(!all)}>
          {all ? T.topDishes(TOP) : T.allDishes(items.length)}
        </button>
      )}
    </section>
  )
}

function Categories({ categories, empty }: { categories: SoldCategory[]; empty: string }) {
  const top = Math.max(1, ...categories.map((c) => c.sales))
  return (
    <section className="ov-card" aria-labelledby="ov-categories-title">
      <h2 id="ov-categories-title">{T.categories}</h2>
      {categories.length === 0 && <p className="ov-none">{empty}</p>}
      <ul className="ov-categories">
        {categories.map((c) => (
          <li key={c.categoryId ?? 'gone'}>
            <span>{c.name ?? T.goneCategory}</span>
            <span className="ov-track" aria-hidden="true">
              <span style={{ width: `${(c.sales / top) * 100}%` }} />
            </span>
            <span className="ov-share">
              <b>{T.baht(showNumber(c.sales))}</b> {c.sharePercent !== null && `${c.sharePercent}%`}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

const some = (names: string[]) => T.andMore(names.slice(0, 4).join(', '), names.length - 4)

function Checks({ report }: { report: Report }) {
  const { itemsWithoutCost: items, optionsWithoutCost: options, slowest } = report
  return (
    <section className="ov-card" aria-labelledby="ov-check-title">
      <h2 id="ov-check-title">{T.check}</h2>
      <ul className="ov-checks">
        {items.length === 0 && options.length === 0 && <li>{T.allCosts}</li>}
        {items.length > 0 && (
          <li>
            <strong>{T.itemsWithoutCost(items.length)}</strong>
            {some(items.map((i) => i.name))} {T.notInProfit}
          </li>
        )}
        {options.length > 0 && (
          <li>
            <strong>{T.optionsWithoutCost(options.length)}</strong>
            {some(options.map((o) => o.name))}
          </li>
        )}
        {slowest.length > 0 && (
          <li>
            <strong>{T.slowest}</strong>
            {slowest.map((s) => T.slowestLine(s.name, showNumber(s.quantity))).join(', ')}
          </li>
        )}
      </ul>
      {items.length + options.length > 0 && (
        <Link className="ov-go" to={MANAGER_MENU.path}>
          {T.toCosts}
        </Link>
      )}
    </section>
  )
}

function OptionsNote({ report }: { report: Totals }) {
  return report.paidOptionsWithoutCost > 0 && <p className="ov-note">{T.optionsWithout(showNumber(report.paidOptionsWithoutCost))}</p>
}

/** The day, month or year on screen, and what is known of it. */
export type Shown =
  | { period: 'day'; state: OverviewState<DayReport> }
  | { period: 'month'; state: OverviewState }
  | { period: 'year'; state: OverviewState<YearReport> }

export type OverviewScreenProps = {
  shown: Shown
  online: boolean
  saving: boolean
  notice: Notice<ExpensesChange> | null
  pictures?: Pictures
  /** another period, or one day, month or year of it */
  onShow: (period: Period, at?: string) => void
  onReload: () => void
  onSave: (change: ExpensesChange) => void
  onDismiss: () => void
}

/** Which days are shown and compared, then the figures; or why there are none. */
function Body<R extends AnyReport>({
  period,
  view,
  state,
  shownText,
  comparedText,
  onReload,
  children,
}: {
  period: Period
  view: OverviewView<R>
  state: OverviewState<R>
  shownText: (report: R) => string
  comparedText: (report: R) => string
  onReload: () => void
  children: (report: R) => ReactNode
}) {
  if (view.kind === 'notAllowed') {
    return (
      <p className="ov-problem wt-big" role="alert">
        {T.notAllowed}
      </p>
    )
  }
  if (view.kind === 'loading') {
    return (
      <p className="ov-problem wt-big wt-big--muted" role="status">
        {T.loading}
      </p>
    )
  }
  if (!('report' in view)) {
    return (
      <div className="ov-problem">
        <p className="wt-big" role="alert">
          {T.unsure}
        </p>
        <p className="wt-hint">{T.unsureHint}</p>
        <button type="button" className="wt-retry" onClick={onReload}>
          {T.retry}
        </button>
      </div>
    )
  }
  const { report } = view
  return (
    <>
      <div className="ov-range">
        <p>
          {shownText(report)}
          {!report.complete && <span className="ov-tag">{T.notOver[period]}</span>}
        </p>
        <p data-part="compare">{comparedText(report)}</p>
        <p className="ov-asof">
          {T.asOf(CLOCK.format(report.serverNow))}
          <button type="button" className="ov-reload" disabled={state.loading} onClick={onReload}>
            {T.reload}
          </button>
        </p>
      </div>
      {view.kind === 'switching' && (
        <p className="ov-switching" role="status">
          {T.switching(periodName(period, state.at!))}
        </p>
      )}
      <div className={view.kind === 'ready' ? 'ov-body' : 'ov-body ov-body--old'} aria-busy={view.kind === 'switching'}>
        {children(report)}
      </div>
    </>
  )
}

export function OverviewScreen({ shown, online, saving, notice, pictures = NO_PICTURES, onShow, onReload, onSave, onDismiss }: OverviewScreenProps) {
  // What was typed for a month stays while another month is looked at.
  const [drafts, setDrafts] = useState<Record<string, Draft | null>>({})
  const wide = useWide()
  const { period, state } = shown
  const { at } = state
  const refused = state.problem === 'not_allowed'

  function body() {
    if (shown.period === 'day') {
      return (
        <Body
          key="day"
          period="day"
          view={overviewView(shown.state, online)}
          state={shown.state}
          shownText={(r) => T.shown(dayRange(r.day, r.day))}
          comparedText={(r) => T.comparedDay(dayRange(r.compare.day, r.compare.day), r.complete)}
          onReload={onReload}
        >
          {(r) => (
            <>
              <Banner items={r.items} empty={T.empty.day} />
              <Kpis report={r} />
              <OptionsNote report={r} />
              <div className="ov-two">
                <section className="ov-card" aria-labelledby="ov-hours-title">
                  <h2 id="ov-hours-title">{T.dayHours}</h2>
                  <p className="ov-hint">{T.dayHoursHint}</p>
                  <DayHoursChart hours={r.hours} />
                </section>
                <Categories categories={r.categories} empty={T.empty.day} />
              </div>
              {r.items.length > 0 && <BestSellers items={r.items} pictures={pictures} wide={wide} />}
            </>
          )}
        </Body>
      )
    }
    if (shown.period === 'year') {
      return (
        <Body
          key="year"
          period="year"
          view={overviewView(shown.state, online)}
          state={shown.state}
          shownText={(r) => T.shown(yearRange(r.from, r.to))}
          comparedText={(r) => T.comparedYear(yearRange(r.compare.from, r.compare.to), r.complete)}
          onReload={onReload}
        >
          {(r) => (
            <>
              <Kpis report={r} />
              <OptionsNote report={r} />
              <section className="ov-card" aria-labelledby="ov-months-title">
                <h2 id="ov-months-title">{T.yearMonths}</h2>
                <p className="ov-hint">{T.yearMonthsHint}</p>
                <MonthsChart months={r.months} chosen={null} last={r.to.slice(0, 7)} onSelect={(month) => onShow('month', month)} />
              </section>
              <YearNet report={r} />
            </>
          )}
        </Body>
      )
    }
    const view = overviewView(shown.state, online)
    return (
      <Body
        key="month"
        period="month"
        view={view}
        state={shown.state}
        shownText={(r) => T.shown(dayRange(r.from, r.to))}
        comparedText={(r) => T.compared(dayRange(r.compare.from, r.compare.to), !r.complete)}
        onReload={onReload}
      >
        {(r) => (
          <>
            <Banner items={r.items} empty={T.empty.month} />
            <Kpis report={r} />
            <OptionsNote report={r} />
            <section className="ov-card" aria-labelledby="ov-days-title">
              <h2 id="ov-days-title">{T.days}</h2>
              <p className="ov-hint">{T.daysHint}</p>
              <DaysChart days={r.days} />
            </section>
            <div className="ov-two">
              <section className="ov-card" aria-labelledby="ov-months-title">
                <h2 id="ov-months-title">{T.months}</h2>
                <p className="ov-hint">{T.monthsHint}</p>
                <MonthsChart months={r.months} chosen={at!} onSelect={(month) => onShow('month', month)} />
              </section>
              <section className="ov-card" aria-labelledby="ov-hours-title">
                <h2 id="ov-hours-title">{T.hours}</h2>
                <p className="ov-hint">{T.hoursHint}</p>
                <HoursChart hours={r.hours} />
              </section>
            </div>
            <ExpensesCard
              key={r.month}
              report={r}
              draft={drafts[r.month] ?? null}
              onDraft={(draft) => setDrafts((all) => ({ ...all, [r.month]: draft }))}
              locked={view.kind !== 'ready'}
              saving={saving}
              onSave={onSave}
            />
            {r.items.length > 0 && <BestSellers items={r.items} pictures={pictures} wide={wide} />}
            <div className="ov-two">
              <Categories categories={r.categories} empty={T.empty.month} />
              <Checks report={r} />
            </div>
          </>
        )}
      </Body>
    )
  }

  // Out of reach with figures on screen: they stay, and are said to be old.
  const stale = !refused && state.report !== null && atOf(state.report) === at && (state.problem !== null || !online)
  return (
    <div className="wt sp">
      {!wide && <ManagerHead title={T.title} />}
      <main className="ov">
        {stale && (
          <div className="wt-banner" role="alert">
            <p className="wt-banner-text">{T.dropped}</p>
          </div>
        )}
        <div className="ov-head">
          {wide && <h1>{T.title}</h1>}
          {!refused && <PeriodSwitch period={period} onShow={onShow} />}
          {!refused && at !== null && (
            <PeriodPicker
              key={period}
              period={period}
              at={at}
              today={state.report ? thaiDay(state.report.serverNow) : null}
              onSelect={(next) => onShow(period, next)}
            />
          )}
        </div>
        {body()}
        <NoticeBar saving={saving && <p>{T.saving}</p>} notice={notice} locked={!online} onRetry={onSave} onDismiss={onDismiss} />
      </main>
    </div>
  )
}

export default function OverviewPage() {
  const { period, day, month, year, online, saving, notice, show, reload, save, dismiss } = useOverview()
  const pictures = usePictures()
  const shown: Shown = period === 'day' ? { period, state: day } : period === 'year' ? { period, state: year } : { period, state: month }
  return (
    <OverviewScreen
      shown={shown}
      online={online}
      saving={saving}
      notice={notice}
      pictures={pictures}
      onShow={show}
      onReload={reload}
      onSave={save}
      onDismiss={dismiss}
    />
  )
}
