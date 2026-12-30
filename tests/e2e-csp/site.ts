// The rules of the small server that serves the built site for npm run test:csp:
// which file a path gets, and which headers. Checked by tests/unit/csp-site.test.ts.
//
// The headers are the ones of public/_headers, the file we ship. ONE thing
// differs from the real host: connect-src also names the local Supabase
// (http and ws), because the build under test talks to it.

import { realpathSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { headersForPath, parseHeadersFile } from '../../scripts/headers-file.ts'

const CSP = 'content-security-policy'

function isLocal(url: URL): boolean {
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
}

/** The value with the local Supabase added to connect-src; every other directive as it was. */
function withLocalSupabase(csp: string, supabaseUrl: string): string {
  const url = new URL(supabaseUrl)
  if (!isLocal(url)) throw new Error('Refusing to run: Supabase is not local')
  const parts = csp.split(';')
  const at = parts.findIndex((p) => p.trim().split(/\s+/)[0] === 'connect-src')
  if (at === -1) throw new Error('public/_headers: the CSP has no connect-src')
  parts[at] = `${parts[at]} http://${url.host} ws://${url.host}`
  return parts.join(';')
}

/** The headers of a path: public/_headers, plus the local Supabase in connect-src. */
export function headersFor(headersText: string, path: string, supabaseUrl: string): Map<string, string> {
  const { rules, problems } = parseHeadersFile(headersText)
  if (problems.length > 0) throw new Error(`public/_headers: ${problems.join('; ')}`)
  const headers = headersForPath(rules, path)
  const csp = headers.get(CSP)
  if (csp === undefined) throw new Error('public/_headers: no enforced Content-Security-Policy')
  return headers.set(CSP, withLocalSupabase(csp, supabaseUrl))
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

/**
 * The file a request path gets: a file of the build folder, else index.html
 * (single-page-application, as wrangler.jsonc says). null: the path points out
 * of the folder, or cannot be read.
 */
export function fileFor(dir: string, path: string): string | null {
  const root = realpathSync(dir)
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return null
  }
  if (decoded.includes('\0')) return null
  const wanted = resolve(root, `.${sep}${decoded}`)
  if (wanted !== root && !wanted.startsWith(root + sep)) return null
  // The host reads _headers, it does not serve it.
  if (wanted === join(root, '_headers') || !isFile(wanted)) return join(root, 'index.html')
  // a link inside the folder may still point out of it
  const real = realpathSync(wanted)
  return real.startsWith(root + sep) ? real : null
}
