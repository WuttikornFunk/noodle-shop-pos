import { defineConfig } from '@playwright/test'
import { loadEnv } from 'vite'

// End-to-end tests in a real browser against the LOCAL Supabase stack (T5.4b).
// Run: npm run test:e2e
// Before: npm run db:start, npm run db:reset, npm run dev:users
// Local only: not part of npm test or CI (they need the local stack).
//
// The browser talks to Supabase with the publishable key only (the app's own
// .env values, through Vite). The test process reads SUPABASE_DB_URL (local
// Postgres, as in the integration tests) to make its own tables and to count
// orders; no secret key is loaded.

Object.assign(process.env, loadEnv('development', process.cwd(), ['VITE_SUPABASE_', 'SUPABASE_DB_URL']))

const PORT = 5180

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '**/*.e2e.ts',
  // One shared database (and the menu is switched off / repriced in some tests).
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  outputDir: 'node_modules/.tmp/playwright-results',
  use: {
    baseURL: `http://localhost:${PORT}`,
    browserName: 'chromium',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    locale: 'th-TH',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
