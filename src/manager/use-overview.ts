// The overview's data and the saving of the expenses. A day, a month and a
// year each keep what was looked at; only the one on screen loads: when the
// screen opens, when it is switched to, when another month is chosen, when the tab is visible again or back
// online, after saving, and every 5 s while the last load failed. In memory
// only: nothing in localStorage or the URL.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { RpcClient } from '../customer/send-order'
import { isObject } from '../kitchen/board'
import { supabase } from '../lib/supabase'
import { expensesNotice, sendExpenses, type ExpensesChange } from './expenses'
import { createOverviewController, INITIAL_OVERVIEW, type AnyReport, type OverviewState, type Period, type ReportOutcome } from './overview-controller'
import { parseDayReport, parseReport, parseYearReport, type DayReport, type Report, type YearReport } from './report'
import { createSaverOf, type SaveState } from './save'
import { onReturn, RETRY_MS, useOnline } from './use-return'

const TIMEOUT_MS = 20_000

/** One question to the database, and how its answer is read. */
type Question<R> = { fn: string; args: Record<string, unknown>; parse: (data: unknown) => R | null }

const askDay = (day: string | null): Question<DayReport> => ({ fn: 'manager_report_day', args: { p_day: day }, parse: parseDayReport })
const askMonth = (month: string | null): Question<Report> => ({
  fn: 'manager_report_month',
  args: { p_month: month === null ? null : `${month}-01` },
  parse: parseReport,
})
const askYear = (year: string | null): Question<YearReport> => ({
  fn: 'manager_report_year',
  args: { p_year: year === null ? null : Number(year) },
  parse: parseYearReport,
})

async function fetchReport<R extends AnyReport>(client: RpcClient, { fn, args, parse }: Question<R>, cancel: AbortSignal): Promise<ReportOutcome<R>> {
  const limit = new AbortController()
  const stop = () => limit.abort()
  const timer = setTimeout(stop, TIMEOUT_MS)
  cancel.addEventListener('abort', stop, { once: true })
  try {
    const { data, error } = await client.rpc(fn, args).abortSignal(limit.signal)
    if (isObject(error) && (error.code === '42501' || (error.code === 'P0001' && error.message === 'staff_not_allowed'))) {
      return { kind: 'not_allowed' }
    }
    const report = error ? null : parse(data)
    return report ? { kind: 'ok', report } : { kind: 'unsure' }
  } catch {
    return { kind: 'unsure' }
  } finally {
    clearTimeout(timer)
    cancel.removeEventListener('abort', stop)
  }
}

type Controls = {
  overviews: Record<Period, Pick<ReturnType<typeof createOverviewController>, 'reload' | 'select' | 'open' | 'dispose'>>
  saver: ReturnType<typeof createSaverOf<ExpensesChange>>
}

export function useOverview() {
  const online = useOnline()
  const [period, setPeriod] = useState<Period>('month')
  const onScreen = useRef<Period>('month')
  const [day, setDay] = useState<OverviewState<DayReport>>(INITIAL_OVERVIEW)
  const [month, setMonth] = useState<OverviewState>(INITIAL_OVERVIEW)
  const [year, setYear] = useState<OverviewState<YearReport>>(INITIAL_OVERVIEW)
  const [save, setSave] = useState<SaveState<ExpensesChange>>({ saving: null, notice: null })
  const controls = useRef<Controls | null>(null)

  useEffect(() => {
    const overviews = {
      day: createOverviewController<DayReport>({ fetch: (at, cancel) => fetchReport(supabase, askDay(at), cancel), onState: setDay }),
      month: createOverviewController({ fetch: (at, cancel) => fetchReport(supabase, askMonth(at), cancel), onState: setMonth }),
      year: createOverviewController<YearReport>({ fetch: (at, cancel) => fetchReport(supabase, askYear(at), cancel), onState: setYear }),
    }
    const saver = createSaverOf<ExpensesChange>({
      send: async (change) => expensesNotice(await sendExpenses(supabase, change), change),
      reload: () => overviews.month.reload(),
      onState: setSave,
    })
    controls.current = { overviews, saver }
    const load = () => void overviews[onScreen.current].reload()
    load()
    const leave = onReturn(load)
    return () => {
      leave()
      for (const overview of Object.values(overviews)) overview.dispose()
      controls.current = null
    }
  }, [])

  const reload = useCallback(() => void controls.current?.overviews[onScreen.current].reload(), [])
  const problem = { day, month, year }[period].problem
  useEffect(() => {
    if (problem !== 'unsure') return
    const timer = setInterval(reload, RETRY_MS)
    return () => clearInterval(timer)
  }, [problem, reload])

  return {
    period,
    day,
    month,
    year,
    online,
    saving: save.saving !== null,
    notice: save.notice,
    reload,
    /** Another period, as it was left; or one day, month or year of it. */
    show: useCallback((next: Period, at?: string) => {
      const same = next === onScreen.current
      onScreen.current = next
      setPeriod(next)
      const overview = controls.current?.overviews[next]
      if (at === undefined) {
        if (!same) void overview?.reload()
      } else if (same) overview?.select(at)
      else void overview?.open(at)
    }, []),
    save: useCallback((change: ExpensesChange) => void controls.current?.saver.save(change), []),
    dismiss: useCallback(() => controls.current?.saver.dismiss(), []),
  }
}
