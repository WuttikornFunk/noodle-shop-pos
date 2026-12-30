import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// T8.1 / Q15 ก: the whole app asks search engines not to index it.
// X-Robots-Tag and host-level throttling of /r/ are T9.2 (host settings).
describe('noindex', () => {
  it('index.html has the robots meta', () => {
    const html = readFileSync('index.html', 'utf8')
    expect(html).toMatch(/<meta\s+name="robots"\s+content="noindex, nofollow"\s*\/?>/)
  })
  it('index.html keeps the no-referrer meta', () => {
    expect(readFileSync('index.html', 'utf8')).toMatch(/<meta\s+name="referrer"\s+content="no-referrer"\s*\/?>/)
  })
  it('public/robots.txt disallows everything', () => {
    const txt = readFileSync('public/robots.txt', 'utf8')
    expect(txt).toMatch(/^User-agent: \*\s*$/m)
    expect(txt).toMatch(/^Disallow: \/\s*$/m)
  })
})
