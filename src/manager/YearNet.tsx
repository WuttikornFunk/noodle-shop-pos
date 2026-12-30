// "กำไรสุทธิ" of a year. The expenses are typed in the report of their month.

import type { YearReport } from './report'
import { allCostUnknown, monthShort, showNumber, yearName } from './report-view'
import { OVERVIEW_TEXT as T } from './texts'

function Net({ report }: { report: YearReport }) {
  const { netProfit, complete, monthsMissingExpenses: missing, expenses } = report
  const unknown = [
    missing.length > 0 ? T.monthsMissing(missing.map(monthShort).join(', ')) : expenses === null && T.noExpenses,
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
      <span>{complete ? T.net : T.netYearToday}</span>
      <strong>{T.baht(showNumber(netProfit))}</strong>
      {loss && <span>{T.loss}</span>}
    </div>
  )
}

export function YearNet({ report }: { report: YearReport }) {
  return (
    <section className="ov-card ov-net" aria-labelledby="ov-net-title">
      <h2 id="ov-net-title">{T.netYear(yearName(report.year))}</h2>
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
          <strong>{report.expenses === null ? T.notEntered : T.baht(showNumber(report.expenses))}</strong>
          {report.expenses !== null && report.monthsMissingExpenses.length > 0 && <span>{T.partly}</span>}
        </div>
        <span className="ov-sign" aria-hidden="true">
          =
        </span>
        <Net report={report} />
      </div>
      <p className="ov-hint">{T.yearExpensesHint}</p>
    </section>
  )
}
