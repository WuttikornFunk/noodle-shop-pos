// T5.1: the link printed in a table's QR code, {base}/t/{token}.
// Pure function, used by scripts/print-table-qr.mjs (and later the app).
// Errors never include the token: it is a secret (anyone with it can order
// for that table).

const TOKEN_PATTERN = /^[0-9a-f]{32,}$/
const SCHEME_PATTERN = /^https?:\/\//

export function buildTableUrl(baseUrl: string, token: string): string {
  if (!SCHEME_PATTERN.test(baseUrl)) {
    throw new Error('buildTableUrl: base URL must start with http:// or https://')
  }
  const base = baseUrl.replace(/\/+$/, '')

  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    throw new Error('buildTableUrl: base URL is not a valid URL')
  }
  if (parsed.hostname === '') {
    throw new Error('buildTableUrl: base URL has no host')
  }
  if (parsed.search !== '' || parsed.hash !== '' || base.includes('?') || base.includes('#')) {
    throw new Error('buildTableUrl: base URL must not have a query string or fragment')
  }

  if (!TOKEN_PATTERN.test(token)) {
    throw new Error('buildTableUrl: token must be at least 32 lower-case hex characters')
  }

  return `${base}/t/${token}`
}
