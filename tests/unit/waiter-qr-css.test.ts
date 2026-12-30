// T7.6 (part 3): the .wt-qr rule of src/waiter/waiter.css (waiter-ui.md 13.5):
// the PromptPay QR is 240 px at most, square on a narrow screen, on its own
// white background. Lives here because vitest does not give CSS text to a
// test under src/ (and src/ has no node types); the component is tested in
// src/waiter/PromptPayQr.test.tsx.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('waiter.css .wt-qr (T7.6)', () => {
  it('keeps the QR 240 px at most and square on a narrow screen, on white', () => {
    const css = readFileSync('src/waiter/waiter.css', 'utf8')
    const rule = /\.wt-qr\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(rule).toMatch(/width:\s*min\(240px,\s*100%\)/)
    expect(rule).toMatch(/height:\s*auto/)
    expect(rule).toMatch(/aspect-ratio:\s*1\s*(\/\s*1)?\s*;/)
    expect(rule).toMatch(/background:\s*#fff/)
  })
})
