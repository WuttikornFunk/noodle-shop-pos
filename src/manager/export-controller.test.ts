// T9.4 part 3: which day is asked for and what is kept of the answers (pure; the
// hook use-manager-export.ts only wires it to React and the browser).
import { describe, expect, it } from 'vitest'
import { createExportController, type ExportState } from './export-controller'
import { exportFixture } from './export/fixture'
import type { ExportOutcome } from './export/fetch'
import { parseExportAnswer, type ExportFile } from './export/parse'

function ok(day: string, serverNow = '2026-03-10T12:34:56+00:00'): ExportOutcome {
  const raw = exportFixture(day)
  raw.server_now = serverNow
  raw.voided_earlier = []
  const answer = parseExportAnswer(raw)
  if (!answer) throw new Error('fixture')
  return { kind: 'ok', answer }
}

function setup(download: (file: ExportFile) => boolean = () => true) {
  const calls: { day: string | null; signal: AbortSignal; answer: (o: ExportOutcome) => void }[] = []
  const states: ExportState[] = []
  const downloaded: string[] = []
  const controller = createExportController({
    fetch: (day, signal) => new Promise<ExportOutcome>((resolve) => calls.push({ day, signal, answer: resolve })),
    download: (file) => {
      downloaded.push(file.filename)
      return download(file)
    },
    onState: (s) => states.push(s),
  })
  const state = () => states[states.length - 1]
  const reply = async (i: number, outcome: ExportOutcome) => {
    calls[i].answer(outcome)
    await Promise.resolve()
    await Promise.resolve()
  }
  return { controller, calls, state, reply, downloaded }
}

describe('the first load', () => {
  it('asks without a day (the database says what today is) and takes answer.day', async () => {
    const t = setup()
    t.controller.reload()
    expect(t.calls[0].day).toBeNull()
    expect(t.state()).toMatchObject({ phase: 'loading', day: null, today: null, answer: null })
    await t.reply(0, ok('2026-03-10'))
    expect(t.state()).toMatchObject({ phase: 'ready', day: '2026-03-10', today: '2026-03-10' })
  })

  it('today (the last day that can be picked) is the Thai day of server_now', async () => {
    const t = setup()
    t.controller.reload()
    await t.reply(0, ok('2026-03-11', '2026-03-10T17:30:00+00:00'))
    expect(t.state().today).toBe('2026-03-11')
  })

  it('failed: unsure, and a retry asks again without a day', async () => {
    const t = setup()
    t.controller.reload()
    await t.reply(0, { kind: 'unsure' })
    expect(t.state()).toMatchObject({ phase: 'unsure', day: null })
    t.controller.reload()
    expect(t.calls[1].day).toBeNull()
  })

  it('not allowed', async () => {
    const t = setup()
    t.controller.reload()
    await t.reply(0, { kind: 'not_allowed' })
    expect(t.state()).toMatchObject({ phase: 'not_allowed', answer: null })
  })
})

describe('changing the day', () => {
  async function ready() {
    const t = setup()
    t.controller.reload()
    await t.reply(0, ok('2026-03-10'))
    return t
  }

  it('asks for that day and drops the old files at once', async () => {
    const t = await ready()
    t.controller.select('2026-03-08')
    expect(t.calls[1].day).toBe('2026-03-08')
    expect(t.state()).toMatchObject({ phase: 'loading', day: '2026-03-08', answer: null, today: '2026-03-10' })
    await t.reply(1, ok('2026-03-08'))
    expect(t.state().answer?.day).toBe('2026-03-08')
  })

  it('an older answer that comes late never replaces the newer day; its request is aborted', async () => {
    const t = await ready()
    t.controller.select('2026-03-07')
    t.controller.select('2026-03-08')
    expect(t.calls[1].signal.aborted).toBe(true)
    expect(t.calls[2].signal.aborted).toBe(false)
    await t.reply(2, ok('2026-03-08'))
    await t.reply(1, ok('2026-03-07'))
    expect(t.state()).toMatchObject({ phase: 'ready', day: '2026-03-08' })
    expect(t.state().answer?.day).toBe('2026-03-08')
  })

  it('an answer of another day than asked is unsure, not shown', async () => {
    const t = await ready()
    t.controller.select('2026-03-08')
    await t.reply(1, ok('2026-03-07'))
    expect(t.state()).toMatchObject({ phase: 'unsure', day: '2026-03-08', answer: null })
  })

  it('a day after today, before 2020, or no date: invalid_day without asking', async () => {
    const t = await ready()
    for (const day of ['2026-03-11', '2019-12-31', '', '2026-02-30']) {
      t.controller.select(day)
      expect(t.state()).toMatchObject({ phase: 'invalid_day', day, answer: null })
    }
    expect(t.calls).toHaveLength(1)
  })

  it('reload asks for the chosen day again', async () => {
    const t = await ready()
    t.controller.select('2026-03-08')
    await t.reply(1, ok('2026-03-08'))
    t.controller.reload()
    expect(t.calls[2].day).toBe('2026-03-08')
  })

  it('after dispose nothing more is told', async () => {
    const t = await ready()
    t.controller.select('2026-03-08')
    const before = t.state()
    t.controller.dispose()
    expect(t.calls[1].signal.aborted).toBe(true)
    await t.reply(1, ok('2026-03-08'))
    expect(t.state()).toBe(before)
  })
})

describe('download', () => {
  it('hands the file of that set to the downloader', async () => {
    const t = setup()
    t.controller.reload()
    await t.reply(0, ok('2026-03-10'))
    t.controller.download('bills')
    expect(t.downloaded).toEqual(['noodle-shop-2026-03-10-bills.csv'])
    expect(t.state().downloadFailed).toBeNull()
  })

  it('a failed download is told; a new load clears it', async () => {
    const t = setup(() => false)
    t.controller.reload()
    await t.reply(0, ok('2026-03-10'))
    t.controller.download('bills')
    expect(t.state().downloadFailed).toBe('bills')
    t.controller.reload()
    expect(t.state().downloadFailed).toBeNull()
  })

  it('an empty set and no answer: nothing is downloaded', async () => {
    const t = setup()
    t.controller.reload()
    t.controller.download('bills')
    await t.reply(0, ok('2026-03-10'))
    t.controller.download('items')
    expect(t.downloaded).toEqual([])
  })
})
