// T9.4 part 3: /manager/export, the day's records as four CSV files (manager
// only, StaffPage checks). Loaded lazily, so none of it is in the customer's
// bundle. Data only through manager_export_day; the csv text is never put on
// the screen, in storage, in the address or in a log.

import type { ExportState } from './export-controller'
import { fileSummaries, MIN_DAY, openBillsWarning, showDay, showThaiTime } from './export-view'
import type { ExportAnswer, ExportKey } from './export/parse'
import { ManagerHead } from './ManagerHead'
import { EXPORT_TEXT as T } from './texts'
import { useManagerExport } from './use-manager-export'
import '../waiter/waiter.css'
import './export.css'

type Actions = {
  onSelect: (day: string) => void
  onReload: () => void
  onDownload: (key: ExportKey) => void
}

function Warnings({ answer, onSelect }: { answer: ExportAnswer; onSelect: (day: string) => void }) {
  const open = openBillsWarning(answer)
  return (
    <>
      {open && (
        <div className="mx-warning" role="alert">
          <p>{T.openBills(open.count, showThaiTime(open.oldestOpenedAt))}</p>
        </div>
      )}
      {answer.voidedEarlier.map((v) => (
        <div key={v.day} className="mx-warning" role="alert">
          <p>{T.voided(showDay(v.day), v.count)}</p>
          <button type="button" className="wt-btn wt-btn--small" onClick={() => onSelect(v.day)}>
            {T.seeDay(showDay(v.day))}
          </button>
        </div>
      ))}
    </>
  )
}

function Files({
  answer,
  failed,
  onDownload,
}: {
  answer: ExportAnswer
  failed: ExportKey | null
  onDownload: (key: ExportKey) => void
}) {
  const files = fileSummaries(answer)
  return (
    <>
      <p className="mx-showing">{T.showing(showDay(answer.day))}</p>
      {files.every((f) => f.rowCount === 0) && <p className="wt-empty">{T.emptyDay}</p>}
      <div className="mx-cards">
      {files.map(({ key, rowCount }) => (
        <section key={key} className="mx-card" aria-label={T.sets[key]}>
          <div className="mx-card-line">
            <h2 className="mx-name">
              {T.sets[key]}
              <span className="mx-count">{rowCount === 0 ? T.noRows : T.rows(rowCount)}</span>
            </h2>
            <button
              type="button"
              className="wt-btn wt-btn--primary mx-download"
              aria-label={T.downloadLabel(T.sets[key])}
              disabled={rowCount === 0}
              onClick={() => onDownload(key)}
            >
              {T.download}
            </button>
          </div>
          {failed === key && (
            <p className="wt-sheet-error" role="alert">
              {T.downloadFailed}
            </p>
          )}
        </section>
      ))}
      </div>
    </>
  )
}

export function ExportScreen({ state, onSelect, onReload, onDownload }: { state: ExportState } & Actions) {
  const { phase, day, today, answer } = state
  return (
    <div className="wt mx" data-page="manager-export">
      <ManagerHead title={T.title} />

      <main className="wt-main">
        {phase === 'not_allowed' ? (
          <p className="wt-big" role="alert">
            {T.notAllowed}
          </p>
        ) : (
          <>
            {day !== null && (
              <div className="mx-controls">
                <label className="mx-day">
                  {T.dayLabel}
                  <input
                    type="date"
                    min={MIN_DAY}
                    max={today ?? undefined}
                    value={day}
                    onChange={(e) => onSelect(e.target.value)}
                  />
                </label>
                <button type="button" className="wt-btn" disabled={phase === 'loading' || phase === 'invalid_day'} onClick={onReload}>
                  {T.reload}
                </button>
              </div>
            )}

            {phase === 'loading' && (
              <p className="wt-big wt-big--muted" role="status">
                {T.loading}
              </p>
            )}
            {phase === 'unsure' && (
              <div className="mx-problem">
                <p className="wt-big" role="alert">
                  {T.unsure}
                </p>
                <p className="wt-hint">{T.unsureHint}</p>
                <button type="button" className="wt-retry" onClick={onReload}>
                  {T.retry}
                </button>
              </div>
            )}
            {phase === 'invalid_day' && (
              <div className="mx-problem">
                <p className="wt-big" role="alert">
                  {T.invalidDay}
                </p>
                <p className="wt-hint">{T.invalidDayHint}</p>
              </div>
            )}
            {phase === 'ready' && answer && (
              <>
                <Warnings answer={answer} onSelect={onSelect} />
                <Files answer={answer} failed={state.downloadFailed} onDownload={onDownload} />
              </>
            )}
          </>
        )}
      </main>
    </div>
  )
}

export default function ExportPage() {
  const { state, select, reload, download } = useManagerExport()
  return <ExportScreen state={state} onSelect={select} onReload={reload} onDownload={download} />
}
