// The menu pictures are plates on a transparent ground: the card shows them
// over its top edge, so an opaque picture would be a square box there.

import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

function chunks(file: Buffer): Map<string, Buffer> {
  const found = new Map<string, Buffer>()
  for (let at = 12; at + 8 <= file.length; ) {
    const size = file.readUInt32LE(at + 4)
    found.set(file.toString('latin1', at, at + 4), file.subarray(at + 8, at + 8 + size))
    at += 8 + size + (size & 1)
  }
  return found
}

describe('public/menu', () => {
  it.each(readdirSync('public/menu'))('%s has a transparent ground', (name) => {
    const parts = chunks(readFileSync(`public/menu/${name}`))
    expect([...parts.keys()]).toContain('ALPH')
    expect(parts.get('VP8X')![0] & 0x10).toBe(0x10)
  })
})
