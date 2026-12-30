// T9.4 part 2: one call of manager_export_day and what came of it.
// Same outcome style as the manager's other calls (save.ts): a refusal with a
// known reason is told apart, anything else is "unsure".

import { isDay, parseExportAnswer, type ExportAnswer } from './parse.ts'

export const EXPORT_TIMEOUT_MS = 30_000

/** The part of the Supabase client used here (rpc(...).abortSignal(...)). */
export type ExportRpcClient = {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): { abortSignal(signal: AbortSignal): PromiseLike<unknown> }
}

export type ExportOutcome =
  | { kind: 'ok'; answer: ExportAnswer }
  | { kind: 'not_allowed' }
  | { kind: 'invalid_day' }
  | { kind: 'unsure' }

/** The time limit, and the caller's own cancel when there is one. */
function limit(timeoutMs: number, cancel?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!cancel) return timeout
  // Not AbortSignal.any: older phones do not have it.
  const both = new AbortController()
  for (const signal of [timeout, cancel]) {
    if (signal.aborted) both.abort()
    else signal.addEventListener('abort', () => both.abort(), { once: true })
  }
  return both.signal
}

/**
 * @param day YYYY-MM-DD, or null = today in Thailand (the database decides)
 * @param cancel aborts a request whose answer is no longer wanted
 */
export async function fetchExportDay(
  client: ExportRpcClient,
  day: string | null,
  timeoutMs: number = EXPORT_TIMEOUT_MS,
  cancel?: AbortSignal,
): Promise<ExportOutcome> {
  if (day !== null && !isDay(day)) return { kind: 'invalid_day' }
  try {
    const reply = await client
      .rpc('manager_export_day', { p_day: day })
      .abortSignal(limit(timeoutMs, cancel))
    if (typeof reply !== 'object' || reply === null) return { kind: 'unsure' }
    const { data, error } = reply as { data?: unknown; error?: unknown }
    if (error !== null && error !== undefined) {
      if (typeof error !== 'object' || Array.isArray(error)) return { kind: 'unsure' }
      const { code, message } = error as { code?: unknown; message?: unknown }
      if (code === '42501') return { kind: 'not_allowed' }
      if (code === 'P0001' && message === 'staff_not_allowed') return { kind: 'not_allowed' }
      if (code === '22023' && message === 'invalid_day') return { kind: 'invalid_day' }
      return { kind: 'unsure' }
    }
    const answer = parseExportAnswer(data)
    if (!answer || (day !== null && answer.day !== day)) return { kind: 'unsure' }
    return { kind: 'ok', answer }
  } catch {
    return { kind: 'unsure' }
  }
}
