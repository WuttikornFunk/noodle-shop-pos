// T9.2 part C1: reads the Cloudflare Workers `_headers` file, so a test can check
// the rules we ship (public/_headers) and what a given path would receive.
//
// Format (https://developers.cloudflare.com/workers/static-assets/headers/):
//   - a line with no indent is a URL pattern: a path (/t/*) or an absolute
//     https URL; one splat (*) at most, and it matches greedily
//   - the indented lines under it are `Name: value`, or `! Name` to remove a
//     header that an EARLIER rule added
//   - `#` starts a comment; at most 100 rules; at most 2,000 characters a line
//   - when several patterns match, all their headers apply in file order and a
//     header set twice is joined with a comma
//
// Not modelled: Cloudflare's own default headers (they are added by the host,
// so how they combine with ours is checked after deploy), and absolute-URL
// patterns (the file has none; they never match a bare path here).

export type HeaderLine = { name: string; value: string; detach: boolean }
export type HeaderRule = { pattern: string; headers: HeaderLine[] }
export type ParsedHeaders = { rules: HeaderRule[]; problems: string[] }

export function parseHeadersFile(text: string): ParsedHeaders {
  const rules: HeaderRule[] = []
  const problems: string[] = []
  let current: HeaderRule | null = null
  let skipping = false // the headers under a bad pattern: one problem is enough

  text.split(/\r?\n/).forEach((raw, index) => {
    const at = `line ${index + 1}`
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) return

    if (!/^\s/.test(raw)) {
      const pattern = raw.trim()
      if (/^https:\/\//.test(pattern) || pattern.startsWith('/')) {
        if (pattern.split('*').length - 1 > 1) problems.push(`${at}: more than one splat in the pattern`)
        skipping = false
        current = { pattern, headers: [] }
        rules.push(current)
      } else {
        current = null
        skipping = true
        problems.push(
          /^http:\/\//.test(pattern)
            ? `${at}: an absolute URL must start with https`
            : `${at}: a pattern must start with / or https://`,
        )
      }
      return
    }

    if (current === null) {
      if (!skipping) problems.push(`${at}: a header line before any pattern`)
      return
    }
    const line = raw.trim()
    const detach = /^!\s+(\S+)$/.exec(line)
    if (detach) {
      current.headers.push({ name: detach[1] as string, value: '', detach: true })
      return
    }
    const header = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+):\s*(.*)$/.exec(line)
    if (header === null) {
      problems.push(`${at}: not a "Name: value" header line`)
      return
    }
    current.headers.push({ name: header[1] as string, value: (header[2] as string).trim(), detach: false })
  })

  return { rules, problems }
}

function matches(pattern: string, path: string): boolean {
  if (!pattern.startsWith('/')) return false
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`).test(path)
}

/** The headers a path would get from these rules: lower-case name -> value. */
export function headersForPath(rules: readonly HeaderRule[], path: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const rule of rules) {
    if (!matches(rule.pattern, path)) continue
    for (const h of rule.headers) {
      const key = h.name.toLowerCase()
      if (h.detach) result.delete(key)
      else result.set(key, result.has(key) ? `${result.get(key)}, ${h.value}` : h.value)
    }
  }
  return result
}
