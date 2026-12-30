// Demo P3b: the pictures of the app are drawings made for this project.
//
//   1. public/menu/ holds the six dishes under the names the menu uses
//      (menu_items.image_path), 640x640, and none is the shop's own photo
//   2. the sources of the icons that are not the favicon are kept outside
//      public/ (they are not served)
//   3. nothing of the Vite template is left in public/

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// sha256 of the shop's photos, replaced on 28 Dec 2026 (they must not come back).
const PHOTOS: Record<string, string> = {
  'kaprao.webp': 'd48beb5e1b1e188f5c84cd1b54301b5cba8d4b355f2eabb15c5857b70b904102',
  'longan.webp': '1d786b05ec5371bc6e0f7a26a70bb1a3fbbef800bb7df6c7789d885a3dfb851c',
  'noodle-dry.webp': '36ff7958b264f539b5262c0ab71d8be8bec2c121c308faf4d279d184bbb267ec',
  'noodle-soup.webp': 'b82801e93c2de869349ef16cb515a302e1a0e63388bac86bceb268ddfaabd553',
  'rice-chicken.webp': 'ab7160f8c2fca331600f5b1f3a69687c62b10d196234a5093008e967c101cc9b',
  'thai-tea.webp': 'cf1bd1ced19f83b009ccf392b68ad5cb11103f4f9dd80ffbede49095a78f3ede',
}

/** Width and height of a WebP: the canvas of an extended file (VP8X), else the VP8 frame header. */
function webpSize(file: Buffer): [number, number] {
  expect(file.toString('latin1', 0, 4) + file.toString('latin1', 8, 12)).toBe('RIFFWEBP')
  const first = file.toString('latin1', 12, 16)
  if (first === 'VP8X') return [file.readUIntLE(24, 3) + 1, file.readUIntLE(27, 3) + 1]
  expect(first).toBe('VP8 ')
  return [file.readUInt16LE(26) & 0x3fff, file.readUInt16LE(28) & 0x3fff]
}

describe('public/menu', () => {
  // The 12 later pictures (20261228200000_menu_pictures.sql).
  const LATER = [
    'fried-rice.webp',
    'garlic-chicken.webp',
    'kana.webp',
    'kaolao-drum.webp',
    'kaolao-shred.webp',
    'kaolao-tun.webp',
    'noodle-drum.webp',
    'noodle-shred.webp',
    'omelet-rice.webp',
    'pakboong.webp',
    'rice-plain.webp',
    'water.webp',
  ]
  it('holds these 18 pictures and nothing else', () => {
    expect(readdirSync('public/menu').sort()).toEqual([...Object.keys(PHOTOS), ...LATER].sort())
  })
  it.each(LATER)('%s is 640x640', (name) => {
    expect(webpSize(readFileSync(`public/menu/${name}`))).toEqual([640, 640])
  })
  it.each(Object.entries(PHOTOS))('%s is a 640x640 drawing, not the photo', (name, photo) => {
    const file = readFileSync(`public/menu/${name}`)
    expect(createHash('sha256').update(file).digest('hex')).not.toBe(photo)
    expect(webpSize(file)).toEqual([640, 640])
  })
})

describe('the icons', () => {
  it('the square and maskable sources are kept outside public/', () => {
    for (const name of ['icon-square.svg', 'icon-maskable.svg']) {
      expect(existsSync(`scripts/icon-art/${name}`), name).toBe(true)
      expect(existsSync(`public/${name}`), name).toBe(false)
      expect(existsSync(`public/icons/${name}`), name).toBe(false)
    }
  })
  it("the template's icons.svg is gone", () => {
    expect(existsSync('public/icons.svg')).toBe(false)
  })
})
