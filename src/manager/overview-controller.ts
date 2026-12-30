// Which day, month or year the overview asks for, and what may be shown of the
// answers. One controller for each of the three. Pure (the screen's hook is
// use-overview.ts). Only the newest question counts. The figures of one month
// are never shown as another month's.

import type { DayReport, Report, YearReport } from './report'

export type Period = 'day' | 'month' | 'year'
export type AnyReport = DayReport | Report | YearReport

/** The day, month or year a report is of: YYYY-MM-DD, YYYY-MM or YYYY. */
export const atOf = (r: AnyReport): string => ('day' in r ? r.day : 'month' in r ? r.month : r.year)

export type ReportOutcome<R extends AnyReport = Report> = { kind: 'ok'; report: R } | { kind: 'not_allowed' } | { kind: 'unsure' }

export type OverviewState<R extends AnyReport = Report> = {
  /** what is asked for, written as atOf; null until the database said which one it is */
  at: string | null
  /** the newest answer, maybe of the month looked at before */
  report: R | null
  loading: boolean
  problem: 'unsure' | 'not_allowed' | null
}

export const INITIAL_OVERVIEW = { at: null, report: null, loading: true, problem: null } satisfies OverviewState

export type OverviewView<R extends AnyReport = Report> =
  | { kind: 'loading' | 'cannotConnect' | 'notAllowed' }
  /** switching: `report` is the month before the press, until the new one is here */
  | { kind: 'ready' | 'stale' | 'switching'; report: R }

export function overviewView<R extends AnyReport>({ at, report, loading, problem }: OverviewState<R>, online: boolean): OverviewView<R> {
  if (problem === 'not_allowed') return { kind: 'notAllowed' }
  if (report !== null && atOf(report) === at) return { kind: problem || !online ? 'stale' : 'ready', report }
  if (problem || !online) return { kind: 'cannotConnect' }
  return report !== null && loading ? { kind: 'switching', report } : { kind: 'loading' }
}

export function createOverviewController<R extends AnyReport = Report>(deps: {
  fetch: (at: string | null, cancel: AbortSignal) => Promise<ReportOutcome<R>>
  onState: (state: OverviewState<R>) => void
}) {
  let state: OverviewState<R> = INITIAL_OVERVIEW
  let latest = 0
  let request: AbortController | null = null

  function set(next: Partial<OverviewState<R>>) {
    state = { ...state, ...next }
    deps.onState(state)
  }

  async function load(at: string | null): Promise<void> {
    const seq = ++latest
    request?.abort()
    request = new AbortController()
    // A reload of the month on screen keeps its problem until it is over.
    set({ at, loading: true, ...(at !== state.at ? { problem: null } : {}) })
    const outcome = await deps.fetch(at, request.signal)
    if (seq !== latest) return
    if (outcome.kind !== 'ok') set({ loading: false, problem: outcome.kind })
    else if (at !== null && atOf(outcome.report) !== at) set({ loading: false, problem: 'unsure' })
    else set({ at: atOf(outcome.report), report: outcome.report, loading: false, problem: null })
  }

  return {
    /** resolves when the answer is in, or not wanted any more */
    reload: (): Promise<void> => load(state.at),
    select(at: string): void {
      if (at !== state.at) void load(at)
    },
    /** asks even when it is the one that was looked at last */
    open: (at: string): Promise<void> => load(at),
    dispose(): void {
      latest++
      request?.abort()
    },
  }
}
