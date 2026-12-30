// Draws the PNG icons in public/icons/. Run after changing a source:
//   node scripts/make-icons.mjs
// Sources: public/favicon.svg (round corners), and in scripts/icon-art/ (not
// served) icon-square.svg for iPhones, which cut their own corners, and
// icon-maskable.svg with the picture inside the safe circle (radius 40%).
// Uses the Chromium that Playwright already installs for the e2e tests.
// Checked by tests/unit/manifest.test.ts.

import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const root = fileURLToPath(new URL('..', import.meta.url))
const out = join(root, 'public', 'icons')

const ICONS = [
  { file: 'icon-192.png', size: 192, from: 'public/favicon.svg', transparent: true },
  { file: 'icon-512.png', size: 512, from: 'public/favicon.svg', transparent: true },
  { file: 'icon-maskable-512.png', size: 512, from: 'scripts/icon-art/icon-maskable.svg', transparent: false },
  { file: 'apple-touch-icon.png', size: 180, from: 'scripts/icon-art/icon-square.svg', transparent: false },
]

mkdirSync(out, { recursive: true })
const browser = await chromium.launch()
try {
  for (const { file, size, from, transparent } of ICONS) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 })
    const src = `data:image/svg+xml;base64,${readFileSync(join(root, from)).toString('base64')}`
    await page.setContent(`<body style="margin:0"><img src="${src}" width="${size}" height="${size}" style="display:block"></body>`)
    await page.locator('img').evaluate((img) => img.decode())
    await page.screenshot({ path: join(out, file), omitBackground: transparent })
    await page.close()
    console.log(`public/icons/${file} ${size}x${size} from ${from}`)
  }
} finally {
  await browser.close()
}
