// Demo P3c: the look of /manager, "ไม่มีสิทธิ์เข้าหน้านี้", "โหลดข้อมูลบัญชี
// ไม่สำเร็จ" and "กำลังโหลด…", in a real browser against the LOCAL Supabase
// stack. Run: npm run test:e2e (local only). Before: npm run dev:users
//
// Only the look changed; who may open what is tested elsewhere.
//
//   1. each page at 360, 390 and 1280: the shop's colours and font, everything
//      pressed at least 44px high, no sideways scroll; /manager is the overview,
//      with its links in the bar at the bottom (narrow) or in the rail (from 1080px)
//   2. dark mode does not change /manager
//   3. "ลองใหม่" on the account page still loads the account

/// <reference lib="dom" />

import { expect, test, type Page } from '@playwright/test'
import { loadEnv } from 'vite'

Object.assign(process.env, loadEnv('development', process.cwd(), ['DEV_USER_PASSWORD']))
const PASSWORD = process.env.DEV_USER_PASSWORD ?? ''
const WHITE = 'rgb(255, 255, 255)'
const CREAM = 'rgb(247, 241, 227)'
const WIDTHS = [360, 390, 1280]
const ROLE = '**/rest/v1/rpc/my_role'

test.use({ actionTimeout: 10_000, navigationTimeout: 15_000 })

const css = (page: Page, selector: string, name: string) =>
  page.locator(selector).first().evaluate((el, n) => getComputedStyle(el).getPropertyValue(n), name)

async function login(page: Page, who: 'manager1' | 'kitchen1') {
  await page.goto('/login')
  await page.getByLabel('อีเมล').fill(`noodle-shop+${who}@example.com`)
  await page.getByLabel('รหัสผ่าน').fill(PASSWORD)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await page.waitForURL(who === 'manager1' ? /\/manager$/ : /\/kitchen$/)
}

async function expectLook(page: Page, widths = WIDTHS) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 })
    await expect(page.locator('.wt-header img')).toBeVisible()
    expect(await css(page, '.wt-header', 'background-color')).toBe(WHITE)
    expect(await css(page, 'body', 'background-color')).toBe(CREAM)
    for (const target of await page.locator('main a, main button, header a, header button').all()) {
      expect((await target.boundingBox())?.height, `${width}px ${await target.innerText()}`).toBeGreaterThanOrEqual(44)
    }
    const w = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth])
    expect(w[0]).toBeLessThanOrEqual(w[1])
  }
}

test('1a + 2. /manager: the overview and four links; the same in dark mode', async ({ page }) => {
  await login(page, 'manager1')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByRole('heading', { level: 1, name: 'ภาพรวม' })).toBeVisible()
  await expect(page.locator('[data-part="kpis"]')).toBeVisible()
  const links = page.locator('.nb a')
  await expect(links).toHaveText(['ภาพรวม', 'เมนู', 'ครัว', 'โต๊ะ'])
  await expectLook(page, [360, 390])
  for (const link of await links.all()) expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(56)
  expect(await css(page, 'h1', 'font-family')).toContain('Kanit')

  await page.setViewportSize({ width: 1280, height: 844 })
  const rail = page.getByRole('navigation', { name: 'หน้าผู้จัดการ' })
  await expect(rail.getByRole('link')).toHaveText(['ภาพรวม', 'จัดการเมนู', 'ส่งออก (CSV)', 'หน้าครัว', 'หน้าเด็กเสิร์ฟ'])
  await expect(page.locator('.nb')).toHaveCount(0)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark' })
  expect(await css(page, 'body', 'background-color')).toBe(CREAM)
  expect(await css(page, '.nb', 'background-color')).toBe(WHITE)
  expect(await css(page, '.nb a:not([data-on])', 'color')).toBe('rgb(74, 85, 71)')
})

test('1b. no permission', async ({ page }) => {
  await login(page, 'kitchen1')
  await page.goto('/manager')
  await expect(page.getByRole('heading', { name: 'ไม่มีสิทธิ์เข้าหน้านี้' })).toBeVisible()
  await expectLook(page)
  await page.getByRole('link', { name: 'กลับไปหน้าครัว', exact: true }).click()
  await expect(page).toHaveURL(/\/kitchen$/)
})

test('1c + 3. the account cannot be loaded; "ลองใหม่" loads it', async ({ page }) => {
  await login(page, 'manager1')
  await page.route(ROLE, (route) => route.abort())
  await page.goto('/manager')
  await expect(page.getByRole('alert')).toHaveText('โหลดข้อมูลบัญชีไม่สำเร็จ', { timeout: 20_000 })
  await expect(page.getByRole('button', { name: 'ออกจากระบบ' })).toBeVisible()
  await expectLook(page)
  await page.unroute(ROLE)
  await page.getByRole('button', { name: 'ลองใหม่' }).click()
  await expect(page.getByRole('heading', { name: 'ภาพรวม' })).toBeVisible()
})

test('1d. loading', async ({ page }) => {
  await login(page, 'manager1')
  let answer = () => {}
  const wait = new Promise<void>((resolve) => (answer = resolve))
  await page.route(ROLE, async (route) => {
    await wait
    await route.continue()
  })
  await page.goto('/manager')
  await expect(page.getByText('กำลังโหลด…')).toBeVisible()
  await expectLook(page)
  answer()
  await expect(page.getByRole('heading', { name: 'ภาพรวม' })).toBeVisible()
})
