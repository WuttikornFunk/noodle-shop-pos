// Demo P2 (T9.2 C3): the web app manifest and the icons.
//
//   1. manifest.webmanifest: the names are src/brand.ts's, the colours are the
//      customer pages' --green and --cream, the three icons exist at the size
//      they claim
//   2. index.html links the manifest, the favicon and the apple-touch icon
//   3. the icons are the logo's picture without its lettering; the maskable one
//      keeps the picture inside the safe circle; it and the apple-touch icon are
//      opaque (iOS paints transparent parts black)
//   4. there is no service worker (owner's decision, T9.2 Q2)
//
// The PNG files are drawn by scripts/make-icons.mjs: icon-192 and icon-512 from
// public/favicon.svg, the maskable and apple-touch ones from scripts/icon-art/.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { SHOP_LOGO, SHOP_NAME, SHOP_SHORT_NAME } from '../../src/brand.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const pub = (path: string) => join(root, 'public', path)
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '')

type Icon = { src: string; sizes: string; type: string; purpose: string }
type Manifest = Record<string, unknown> & { icons: Icon[] }
const manifest = (): Manifest => JSON.parse(read(pub('manifest.webmanifest')) || '{"icons":[]}') as Manifest

function cssColour(name: string): string | undefined {
  return new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`).exec(read(join(root, 'src/customer/customer.css')))?.[1]
}

/** An 8-bit RGB / RGBA PNG without interlacing -> its size and a pixel reader. */
function png(path: string) {
  const file = readFileSync(path)
  expect(file.subarray(1, 4).toString('latin1')).toBe('PNG')
  const [width, height, depth, colour, interlace] = [file.readUInt32BE(16), file.readUInt32BE(20), file[24], file[25], file[28]]
  expect([depth, interlace]).toEqual([8, 0])
  expect([2, 6]).toContain(colour)
  const bpp = colour === 6 ? 4 : 3
  const data: Buffer[] = []
  for (let at = 8; at < file.length; at += 12 + file.readUInt32BE(at)) {
    if (file.toString('latin1', at + 4, at + 8) === 'IDAT') data.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)))
  }
  const raw = inflateSync(Buffer.concat(data))
  const stride = width * bpp
  const px = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0
      const b = y > 0 ? px[(y - 1) * stride + x] : 0
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0
      const p = a + b - c
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      px[y * stride + x] = raw[y * (stride + 1) + 1 + x] + [0, a, b, (a + b) >> 1, paeth][filter]
    }
  }
  return {
    width,
    height,
    /** [r, g, b, a] */
    at: (x: number, y: number) => {
      const i = y * stride + x * bpp
      return [px[i], px[i + 1], px[i + 2], bpp === 4 ? px[i + 3] : 255]
    },
  }
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))

describe('manifest.webmanifest', () => {
  it('has the names of src/brand.ts', () => {
    expect(manifest().name).toBe(SHOP_NAME)
    expect(manifest().short_name).toBe(SHOP_SHORT_NAME)
  })

  it('opens the app on its own at /, in Thai', () => {
    expect(manifest()).toMatchObject({ lang: 'th', start_url: '/', scope: '/', display: 'standalone' })
  })

  it('uses the colours of the customer pages', () => {
    expect(cssColour('green')).toBeDefined()
    expect(manifest().theme_color).toBe(cssColour('green'))
    expect(manifest().background_color).toBe(cssColour('cream'))
  })

  it('names three icons: 192, 512 and a maskable 512', () => {
    expect(manifest().icons.map((i) => `${i.sizes} ${i.purpose} ${i.type}`)).toEqual([
      '192x192 any image/png',
      '512x512 any image/png',
      '512x512 maskable image/png',
    ])
  })

  it('every icon is a file of the size it claims', () => {
    expect(manifest().icons).toHaveLength(3)
    for (const icon of manifest().icons) {
      const { width, height } = png(pub(icon.src))
      expect(`${width}x${height}`).toBe(icon.sizes)
    }
  })
})

describe('index.html', () => {
  const html = read(join(root, 'index.html'))
  it('links the manifest, the favicon and the apple-touch icon, with the theme colour', () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />')
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />')
    expect(html).toContain('<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />')
    expect(html).toContain(`<meta name="theme-color" content="${cssColour('green')}" />`)
  })
})

describe('the icons', () => {
  const shapes = (svg: string) => [...svg.matchAll(/<(?:path|ellipse)\b[^>]*>/g)].map((m) => m[0])

  it("the favicon is the logo's picture, without the lettering", () => {
    const logo = shapes(read(pub(SHOP_LOGO.src)))
    // the logo's last two shapes are its two lines of lettering
    expect(shapes(read(pub('favicon.svg')))).toEqual(logo.slice(0, -2))
    expect(read(pub('favicon.svg'))).not.toMatch(/<(text|script|style|image|use)\b|href=/i)
  })

  it('the apple-touch icon is 180 px and opaque', () => {
    expect(existsSync(pub('icons/apple-touch-icon.png'))).toBe(true)
    const icon = png(pub('icons/apple-touch-icon.png'))
    expect([icon.width, icon.height]).toEqual([180, 180])
    for (const [x, y] of [[0, 0], [179, 0], [0, 179], [179, 179]]) expect(icon.at(x, y)[3]).toBe(255)
  })

  it('the maskable icon is opaque and plain green outside the safe circle (radius 40%)', () => {
    expect(existsSync(pub('icons/icon-maskable-512.png'))).toBe(true)
    const icon = png(pub('icons/icon-maskable-512.png'))
    const green = [...rgb(cssColour('green') ?? ''), 255].join()
    let outside = 0
    let drawn = 0
    for (let y = 0; y < icon.height; y++) {
      for (let x = 0; x < icon.width; x++) {
        const plain = icon.at(x, y).join() === green
        if (!plain) drawn++
        if (!plain && Math.hypot(x + 0.5 - 256, y + 0.5 - 256) > 512 * 0.4) outside++
      }
    }
    expect(outside).toBe(0)
    expect(drawn).toBeGreaterThan(512 * 512 * 0.15)
  })
})

describe('no service worker', () => {
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      return statSync(path).isDirectory() ? walk(path) : [path]
    })
  }
  it('nothing registers one, and public/ has no script', () => {
    const files = [...walk(join(root, 'src')).filter((f) => /\.tsx?$/.test(f)), join(root, 'index.html'), join(root, 'vite.config.ts')]
    expect(files.filter((f) => /serviceWorker|workbox|vite-plugin-pwa/.test(readFileSync(f, 'utf8')))).toEqual([])
    expect(walk(join(root, 'public')).filter((f) => /\.m?js$/.test(f))).toEqual([])
  })
})
