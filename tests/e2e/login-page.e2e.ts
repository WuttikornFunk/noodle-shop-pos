// Demo P3b: the look of the login page, in a real browser against the LOCAL
// Supabase stack. Run: npm run test:e2e (local only). Before: npm run dev:users
//
// Only the look changed: the labels, the button's name and the error text are
// the ones every other e2e test uses to log in.
//
//   1. the cartoon, the shop's colours and fonts; the fields' text is at least
//      16px (iPhones zoom in on smaller) and everything pressed is at least
//      44px high; no sideways scroll at 360, 390 and 1280
//   2. dark mode does not change it
//   3. a wrong password: the same text for every case, and the form still works

/// <reference lib="dom" />

import { expect, test, type Page } from '@playwright/test'

const WRONG_LOGIN = 'อีเมลหรือรหัสผ่านไม่ถูกต้อง'
const PEACH = 'rgb(252, 235, 221)'
const CREAM = 'rgb(247, 241, 227)'

const email = (page: Page) => page.getByLabel('อีเมล')
const password = (page: Page) => page.getByLabel('รหัสผ่าน')
const button = (page: Page) => page.getByRole('button', { name: 'เข้าสู่ระบบ' })
const css = (page: Page, selector: string, name: string) =>
  page.locator(selector).first().evaluate((el, n) => getComputedStyle(el).getPropertyValue(n), name)

for (const width of [360, 390, 1280]) {
  test(`1. the look at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/login')
    await expect(page.getByRole('heading', { name: 'เข้าสู่ระบบพนักงาน' })).toBeVisible()
    await expect(page.locator('.lg-shop img')).toBeVisible()
    expect(await css(page, '.lg-shop', 'background-color')).toBe(PEACH)
    expect(await css(page, '.lg', 'background-color')).toBe(width < 900 ? CREAM : 'rgb(223, 233, 220)')
    expect(await css(page, 'h1', 'font-family')).toContain('Kanit')
    for (const field of [email(page), password(page)]) {
      expect((await field.boundingBox())?.height).toBeGreaterThanOrEqual(44)
      expect(await field.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16)
    }
    expect((await button(page).boundingBox())?.height).toBeGreaterThanOrEqual(44)
    const w = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth])
    expect(w[0]).toBeLessThanOrEqual(w[1])
  })
}

test('2. dark mode: the same light page', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/login')
  await expect(button(page)).toBeVisible()
  expect(await css(page, '.lg', 'background-color')).toBe(CREAM)
  expect(await css(page, 'input[name=email]', 'background-color')).toBe('rgb(255, 255, 255)')
  expect(await css(page, 'h1', 'color')).toBe('rgb(26, 36, 25)')
})

test('3. a wrong password: the error text, the email kept, the password cleared', async ({ page }) => {
  await page.goto('/login')
  await email(page).fill('nobody@example.com')
  await password(page).fill('not-the-password')
  await button(page).click()
  await expect(page.getByRole('alert')).toHaveText(WRONG_LOGIN)
  await expect(email(page)).toHaveValue('nobody@example.com')
  await expect(password(page)).toHaveValue('')
  await expect(button(page)).toBeEnabled()
})
