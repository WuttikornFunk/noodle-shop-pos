// T8.1 / T7.7 part 2: the receipt link the waiter shows (rpc waiter_get_receipt_link).
//
// The answer is exactly {token: 32 lower-case hex}; anything else is a
// failure. The link is origin + /r/ + token. The token is kept by the caller
// in the sheet's state only and never logged; the error of a failed call is
// not kept.

export type LinkOutcome =
  | { kind: 'ok'; token: string }
  | { kind: 'notFound' }
  | { kind: 'notAllowed' }
  | { kind: 'failed' }

/** The token of waiter_get_receipt_link's answer, or null for anything not exactly {token}. */
export function parseReceiptLink(data: unknown): string | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const keys = Object.keys(data)
  if (keys.length !== 1 || keys[0] !== 'token') return null
  const token = (data as { token: unknown }).token
  return typeof token === 'string' && /^[0-9a-f]{32}$/.test(token) ? token : null
}

export function receiptUrl(origin: string, token: string): string {
  return `${origin}/r/${token}`
}

export function classifyLinkResult(result: { data?: unknown; error?: { code?: string; message?: string } | null }): LinkOutcome {
  const err = result.error
  if (err !== null && err !== undefined) {
    if (err.code === 'P0001' && err.message === 'bill_not_found') return { kind: 'notFound' }
    if (err.code === 'P0001' && err.message === 'staff_not_allowed') return { kind: 'notAllowed' }
    return { kind: 'failed' }
  }
  const token = parseReceiptLink(result.data)
  return token === null ? { kind: 'failed' } : { kind: 'ok', token }
}
