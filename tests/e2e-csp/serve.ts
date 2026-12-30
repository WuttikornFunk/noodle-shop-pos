// npm run test:csp: builds the site with the LOCAL Supabase values into a
// folder of its own (never dist/), then serves it on 127.0.0.1 with the headers
// of public/_headers. Started by playwright.csp.config.ts. The rules are in
// site.ts.

import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, loadEnv } from 'vite'
import { fileFor, headersFor } from './site.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const outDir = join(root, 'node_modules', '.tmp', 'csp-dist')
const port = Number(process.argv[2])
if (!Number.isInteger(port) || port <= 0) throw new Error('Usage: node tests/e2e-csp/serve.ts <port>')

const supabaseUrl = loadEnv('production', root, 'VITE_SUPABASE_').VITE_SUPABASE_URL ?? ''
const headersText = readFileSync(join(root, 'public', '_headers'), 'utf8')
// Before the build: throws when Supabase is not local or the CSP is not enforced.
headersFor(headersText, '/', supabaseUrl)

await build({ root, logLevel: 'warn', build: { outDir, emptyOutDir: true } })

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

createServer((request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405).end()
    return
  }
  const path = (request.url ?? '/').split('?')[0] as string
  const file = path.startsWith('/') ? fileFor(outDir, path) : null
  if (file === null) {
    response.writeHead(404).end()
    return
  }
  const headers = Object.fromEntries(headersFor(headersText, path, supabaseUrl))
  response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', ...headers })
  response.end(request.method === 'HEAD' ? undefined : readFileSync(file))
}).listen(port, '127.0.0.1')
