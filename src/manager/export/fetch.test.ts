// T9.4 part 2: the call of manager_export_day and its outcomes.
import { describe, expect, it } from 'vitest'
import { exportFixture } from './fixture'
import { fetchExportDay } from './fetch'

type Reply = { data?: unknown; error?: unknown } | (() => never)

function clientReturning(reply: Reply, calls: { fn: string; args: Record<string, unknown> }[] = []) {
  return {
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args })
      return {
        abortSignal: () => (typeof reply === 'function' ? Promise.resolve().then(reply) : Promise.resolve(reply)),
      }
    },
  }
}

describe('fetchExportDay', () => {
  it('asks manager_export_day for the day and returns the parsed answer', async () => {
    const calls: { fn: string; args: Record<string, unknown> }[] = []
    const out = await fetchExportDay(clientReturning({ data: exportFixture(), error: null }, calls), '2026-03-10')
    expect(calls).toEqual([{ fn: 'manager_export_day', args: { p_day: '2026-03-10' } }])
    expect(out.kind).toBe('ok')
    if (out.kind === 'ok') {
      expect(out.answer.day).toBe('2026-03-10')
      expect(out.answer.files).toHaveLength(4)
    }
  })

  it('no day (null) = the database decides: today in Thailand', async () => {
    const calls: { fn: string; args: Record<string, unknown> }[] = []
    const out = await fetchExportDay(clientReturning({ data: exportFixture('2026-03-12'), error: null }, calls), null)
    expect(calls[0].args).toEqual({ p_day: null })
    expect(out.kind).toBe('ok')
  })

  it('42501 and staff_not_allowed: not_allowed', async () => {
    expect(await fetchExportDay(clientReturning({ data: null, error: { code: '42501', message: 'permission denied' } }), null)).toEqual({ kind: 'not_allowed' })
    expect(await fetchExportDay(clientReturning({ data: null, error: { code: 'P0001', message: 'staff_not_allowed' } }), null)).toEqual({ kind: 'not_allowed' })
  })

  it('22023 invalid_day: invalid_day', async () => {
    expect(await fetchExportDay(clientReturning({ data: null, error: { code: '22023', message: 'invalid_day' } }), '2026-03-10')).toEqual({ kind: 'invalid_day' })
  })

  it('anything else is unsure: other codes, a thrown error, no answer', async () => {
    expect(await fetchExportDay(clientReturning({ data: null, error: { code: 'P0001', message: 'something_else' } }), null)).toEqual({ kind: 'unsure' })
    expect(await fetchExportDay(clientReturning({ data: null, error: { code: '22023', message: 'invalid_price' } }), null)).toEqual({ kind: 'unsure' })
    expect(await fetchExportDay(clientReturning({ data: null, error: 'boom' }), null)).toEqual({ kind: 'unsure' })
    expect(await fetchExportDay(clientReturning({ data: null, error: { message: 'Failed to fetch' } }), null)).toEqual({ kind: 'unsure' })
    expect(await fetchExportDay(clientReturning(() => { throw new Error('network') }), null)).toEqual({ kind: 'unsure' })
    expect(await fetchExportDay(clientReturning({ data: null, error: null }), null)).toEqual({ kind: 'unsure' })
  })

  it('a garbled answer is unsure, never partial data', async () => {
    const raw = exportFixture()
    raw.files[0].row_count = -1
    expect(await fetchExportDay(clientReturning({ data: raw, error: null }), null)).toEqual({ kind: 'unsure' })
    expect(await fetchExportDay(clientReturning({ data: { ...exportFixture(), extra: 1 }, error: null }), null)).toEqual({ kind: 'unsure' })
  })

  it('an answer for another day than the one asked is unsure', async () => {
    expect(await fetchExportDay(clientReturning({ data: exportFixture('2026-03-11'), error: null }), '2026-03-10')).toEqual({ kind: 'unsure' })
  })

  it('a day that is not a date is invalid_day without calling the database', async () => {
    const calls: { fn: string; args: Record<string, unknown> }[] = []
    for (const day of ['2026-3-1', '2026-02-30', '', 'today', '2026-03-10T00:00:00Z', '10/03/2026']) {
      expect(await fetchExportDay(clientReturning({ data: exportFixture(), error: null }, calls), day)).toEqual({ kind: 'invalid_day' })
    }
    expect(calls).toEqual([])
  })

  it('gives up after the time limit (unsure) when the answer never comes', async () => {
    const never = {
      rpc: () => ({
        abortSignal: (signal: AbortSignal) =>
          new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
      }),
    }
    expect(await fetchExportDay(never, null, 20)).toEqual({ kind: 'unsure' })
  })
})
