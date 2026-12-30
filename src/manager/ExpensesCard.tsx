// "กำไรสุทธิ" and the four boxes of the month's expenses. "ใช้ตามเดือนก่อน"
// only fills boxes; nothing is saved before "บันทึก" is pressed.

import { useEffect } from 'react'
import {
  amountOf,
  amountsOf,
  EXPENSE_KINDS,
  EXPENSE_MAX_DIGITS,
  fillFromPrevious,
  sameAmounts,
  textsOf,
  type Amounts,
  type AmountTexts,
  type ExpensesChange,
} from './expenses'
import type { Report } from './report'
import { allCostUnknown, monthName, showNumber } from './report-view'
import { OVERVIEW_TEXT as T } from './texts'

/**
 * What was typed and is not saved. seen: the amounts the database had when the
 * typing began, sent as the expected ones; null after a press of "บันทึก": the
 * ones on screen then are the ones the manager has seen.
 */
export type Draft = { texts: AmountTexts; seen: Amounts | null; filled: boolean }

const WHEN = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

function Net({ report }: { report: Report }) {
  const { expenses, netProfit, complete } = report
  const names = expenses.missing.map((k) => T.kinds[k]).join(', ')
  const unknown = [
    netProfit === null && (expenses.missing.length === EXPENSE_KINDS.length ? T.noExpenses : T.expensesMissing(names)),
    allCostUnknown(report) && T.noCost,
  ].filter((x) => x !== false)

  if (netProfit === null || unknown.length > 0) {
    return (
      <div className="ov-sum ov-sum--unknown" data-part="net">
        <span>{T.net}</span>
        <strong>{T.netUnknown}</strong>
        <span>{unknown.join(' · ')}</span>
      </div>
    )
  }
  const loss = complete && netProfit < 0
  return (
    <div className={loss ? 'ov-sum ov-sum--loss' : 'ov-sum ov-sum--net'} data-part="net">
      <span>{complete ? T.net : T.netToday}</span>
      <strong>{T.baht(showNumber(netProfit))}</strong>
      {loss && <span>{T.loss}</span>}
    </div>
  )
}

export function ExpensesCard({
  report,
  draft,
  onDraft,
  locked,
  saving,
  onSave,
}: {
  report: Report
  draft: Draft | null
  onDraft: (draft: Draft | null) => void
  locked: boolean
  saving: boolean
  onSave: (change: ExpensesChange) => void
}) {
  const { expenses, previousExpenses, month } = report
  const stored = expenses.amounts
  const texts = draft?.texts ?? textsOf(stored)
  const amounts = amountsOf(texts)
  const dirty = amounts === null || !sameAmounts(amounts, stored)
  const filled = fillFromPrevious(texts, previousExpenses.amounts)
  const canFill = EXPENSE_KINDS.some((k) => filled[k] !== texts[k])

  // Saved (or typed back to what is saved): nothing is left to keep.
  useEffect(() => {
    if (draft && !dirty) onDraft(null)
  }, [draft, dirty, onDraft])

  const change = (next: AmountTexts, byFilling: boolean) =>
    onDraft({ texts: next, seen: draft ? draft.seen : stored, filled: byFilling })

  return (
    <section className="ov-card ov-net" aria-labelledby="ov-net-title">
      <div className="ov-card-head">
        <h2 id="ov-net-title">{T.netOf(monthName(month))}</h2>
        {expenses.lastChange && <p className="ov-hint">{T.lastChange(expenses.lastChange.byName, WHEN.format(expenses.lastChange.at))}</p>}
      </div>
      <div className="ov-sums">
        <div className="ov-sum ov-sum--gross">
          <span>{T.gross}</span>
          <strong>{allCostUnknown(report) ? T.noCost : T.baht(showNumber(report.grossProfit))}</strong>
        </div>
        <span className="ov-sign" aria-hidden="true">
          −
        </span>
        <div className="ov-sum ov-sum--spent">
          <span>{T.expenses}</span>
          <strong>{expenses.total === null ? T.notEntered : T.baht(showNumber(expenses.total))}</strong>
          {expenses.total !== null && expenses.missing.length > 0 && <span>{T.partly}</span>}
        </div>
        <span className="ov-sign" aria-hidden="true">
          =
        </span>
        <Net report={report} />
      </div>
      {!report.complete && report.netProfit !== null && !allCostUnknown(report) && <p className="ov-note">{T.netTodayHint}</p>}
      <form
        className="ov-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (!amounts || !dirty || locked || saving) return
          onSave({ month, expected: draft?.seen ?? stored, amounts })
          onDraft({ texts, seen: null, filled: false })
        }}
      >
        <p className="ov-hint">{T.expensesHint}</p>
        <div className="ov-fields">
          {EXPENSE_KINDS.map((k) => {
            const bad = amountOf(texts[k]) === undefined
            const differs = !bad && amountOf(texts[k]) !== stored[k]
            return (
              <div key={k} className="ov-field">
                <label htmlFor={`ov-${k}`}>{T.kinds[k]}</label>
                <input
                  id={`ov-${k}`}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={EXPENSE_MAX_DIGITS}
                  placeholder={T.notEntered}
                  value={texts[k]}
                  disabled={saving}
                  aria-invalid={bad || undefined}
                  aria-describedby={bad || differs ? `ov-${k}-hint` : undefined}
                  onChange={(e) => change({ ...texts, [k]: e.target.value.replace(/[^0-9]/g, '') }, false)}
                />
                {(bad || differs) && (
                  <p id={`ov-${k}-hint`} className={bad ? 'ov-bad' : 'ov-hint'}>
                    {bad ? T.invalidAmount : stored[k] === null ? T.storedNone : T.stored(showNumber(stored[k]))}
                  </p>
                )}
              </div>
            )
          })}
        </div>
        <p className="ov-filled" data-part="filled" role="status">
          {draft?.filled && dirty ? T.filled : ''}
        </p>
        <div className="ov-actions">
          <button type="button" className="wt-btn" disabled={!canFill || saving} onClick={() => change(filled, true)}>
            {T.useLast}
          </button>
          <button type="submit" className="wt-btn wt-btn--primary" data-action="save-expenses" disabled={!amounts || !dirty || locked || saving}>
            {saving ? T.saving : T.save}
          </button>
        </div>
      </form>
    </section>
  )
}
