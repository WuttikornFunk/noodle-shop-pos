// T9.4 part 3: which day is asked for and what is kept of the answers. Pure (the
// screen's hook is use-manager-export.ts).
//
// Only the newest request counts; an older one is aborted. The files of one day
// are dropped as soon as another day is chosen, so a file is never offered
// under the wrong date. Nothing is loaded again by itself. The answer is held
// in memory only.

import { fileSummaries, MIN_DAY, thaiDay } from './export-view'
import type { ExportOutcome } from './export/fetch'
import { isDay, type ExportAnswer, type ExportFile, type ExportKey } from './export/parse'

export type ExportState = {
  phase: 'loading' | 'ready' | 'unsure' | 'not_allowed' | 'invalid_day'
  /** the chosen day; null until the database said what today is */
  day: string | null
  /** today in Thailand by the database clock: the last day that can be chosen */
  today: string | null
  /** of `day`, and only when ready */
  answer: ExportAnswer | null
  downloadFailed: ExportKey | null
}

export const INITIAL_EXPORT: ExportState = {
  phase: 'loading',
  day: null,
  today: null,
  answer: null,
  downloadFailed: null,
}

export function createExportController(deps: {
  fetch: (day: string | null, cancel: AbortSignal) => Promise<ExportOutcome>
  download: (file: ExportFile) => boolean
  onState: (state: ExportState) => void
}) {
  let state = INITIAL_EXPORT
  let latest = 0
  let request: AbortController | null = null

  function set(next: Partial<ExportState>) {
    state = { ...state, ...next }
    deps.onState(state)
  }

  /** Forget the request in flight: its answer is not wanted any more. */
  function drop() {
    latest++
    request?.abort()
    request = null
  }

  async function load(day: string | null) {
    drop()
    const seq = latest
    request = new AbortController()
    set({ phase: 'loading', day, answer: null, downloadFailed: null })
    const outcome = await deps.fetch(day, request.signal)
    if (seq !== latest) return
    if (outcome.kind !== 'ok') {
      set({ phase: outcome.kind })
    } else if (day !== null && outcome.answer.day !== day) {
      set({ phase: 'unsure' })
    } else {
      set({ phase: 'ready', day: outcome.answer.day, today: thaiDay(outcome.answer.serverNow), answer: outcome.answer })
    }
  }

  return {
    reload(): void {
      if (state.phase === 'invalid_day') return
      void load(state.day)
    },
    select(day: string): void {
      if (!isDay(day) || day < MIN_DAY || (state.today !== null && day > state.today)) {
        drop()
        set({ phase: 'invalid_day', day, answer: null, downloadFailed: null })
        return
      }
      void load(day)
    },
    download(key: ExportKey): void {
      const { answer } = state
      if (!answer) return
      const summary = fileSummaries(answer).find((f) => f.key === key)
      const file = answer.files.find((f) => f.key === key)
      if (!file || !summary || summary.rowCount === 0) return
      set({ downloadFailed: deps.download(file) ? null : key })
    },
    dispose: drop,
  }
}
