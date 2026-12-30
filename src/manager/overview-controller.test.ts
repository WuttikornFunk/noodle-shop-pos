import { describe, expect, it } from 'vitest'
import { atOf, createOverviewController, overviewView, type OverviewState, type ReportOutcome } from './overview-controller'
import { parseDayReport, parseReport, parseYearReport, type DayReport, type Report } from './report'
import { dayAnswer, reportAnswer, yearAnswer } from './report-fixture'

const report = (month = '2026-12'): Report => ({ ...parseReport(reportAnswer())!, month })
const ok = (month?: string): ReportOutcome => ({ kind: 'ok', report: report(month) })

function harness() {
  const asked: { month: string | null; answer: (o: ReportOutcome) => Promise<void> }[] = []
  let state!: OverviewState
  const controller = createOverviewController<Report>({
    fetch: (month) =>
      new Promise((resolve) =>
        asked.push({
          month,
          answer: async (o) => {
            resolve(o)
            await new Promise((r) => setTimeout(r))
          },
        }),
      ),
    onState: (s) => (state = s),
  })
  return { controller, asked, view: (online = true) => overviewView(state, online).kind, state: () => state }
}

describe('the overview’s data', () => {
  it('the first question has no month: the database says which one it is', async () => {
    const h = harness()
    void h.controller.reload()
    expect(h.asked[0].month).toBeNull()
    expect(h.view()).toBe('loading')
    await h.asked[0].answer(ok())
    expect(h.state().at).toBe('2026-12')
    expect(h.view()).toBe('ready')
  })

  it('another month: the old figures are not shown as that month’s', async () => {
    const h = harness()
    void h.controller.reload()
    await h.asked[0].answer(ok())
    h.controller.select('2026-11')
    expect(h.asked[1].month).toBe('2026-11')
    expect(h.view()).toBe('switching')
    await h.asked[1].answer({ kind: 'unsure' })
    expect(h.view()).toBe('cannotConnect')
    void h.controller.reload()
    expect(h.asked[2].month).toBe('2026-11')
    await h.asked[2].answer(ok('2026-11'))
    expect(h.view()).toBe('ready')
  })

  it('a late answer of an older question is dropped', async () => {
    const h = harness()
    void h.controller.reload()
    await h.asked[0].answer(ok())
    h.controller.select('2026-11')
    h.controller.select('2026-10')
    await h.asked[2].answer(ok('2026-10'))
    await h.asked[1].answer(ok('2026-11'))
    expect(h.state().report?.month).toBe('2026-10')
  })

  it('an answer about another month is no answer', async () => {
    const h = harness()
    void h.controller.reload()
    await h.asked[0].answer(ok())
    h.controller.select('2026-11')
    await h.asked[1].answer(ok('2026-10'))
    expect(h.view()).toBe('cannotConnect')
  })

  it('a reload that fails keeps the figures, marked as old; so does being offline', async () => {
    const h = harness()
    void h.controller.reload()
    await h.asked[0].answer(ok())
    expect(h.view(false)).toBe('stale')
    void h.controller.reload()
    expect(h.view()).toBe('ready')
    await h.asked[1].answer({ kind: 'unsure' })
    expect(h.view()).toBe('stale')
  })

  it('no permission any more: no figures', async () => {
    const h = harness()
    void h.controller.reload()
    await h.asked[0].answer(ok())
    void h.controller.reload()
    await h.asked[1].answer({ kind: 'not_allowed' })
    expect(h.view()).toBe('notAllowed')
  })

  it('offline with nothing loaded: cannot connect', () => {
    const h = harness()
    void h.controller.reload()
    expect(h.view(false)).toBe('cannotConnect')
  })
})

describe('a day and a year', () => {
  it('what a report is of', () => {
    expect(atOf(parseDayReport(dayAnswer())!)).toBe('2026-12-29')
    expect(atOf(parseReport(reportAnswer())!)).toBe('2026-12')
    expect(atOf(parseYearReport(yearAnswer())!)).toBe('2026')
  })

  it('a day is asked for and answered as a month is; another day is no answer', async () => {
    const asked: (string | null)[] = []
    let state!: OverviewState<DayReport>
    const controller = createOverviewController<DayReport>({
      fetch: async (at) => {
        asked.push(at)
        return { kind: 'ok', report: parseDayReport(dayAnswer())! }
      },
      onState: (s) => (state = s),
    })
    await controller.reload()
    expect(state).toMatchObject({ at: '2026-12-29', problem: null })
    await controller.open('2026-12-29')
    expect(asked).toEqual([null, '2026-12-29'])
    await controller.open('2026-12-28')
    expect(state).toMatchObject({ at: '2026-12-28', problem: 'unsure' })
    expect(overviewView(state, true).kind).toBe('cannotConnect')
  })
})
