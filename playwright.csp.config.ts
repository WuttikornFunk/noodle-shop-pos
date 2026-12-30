import { defineConfig } from '@playwright/test'
import { loadEnv } from 'vite'

// The BUILT site under the enforced CSP of public/_headers, against the LOCAL
// Supabase stack. Run: npm run test:csp
// Before: npm run db:start, npm run db:reset, npm run dev:users
// Local only, like npm run test:e2e. Do not run the two at the same time: they
// share one database.

Object.assign(process.env, loadEnv('development', process.cwd(), ['VITE_SUPABASE_', 'SUPABASE_DB_URL', 'DEV_USER_PASSWORD']))

const PORT = 5190

export default defineConfig({
  testDir: 'tests/e2e-csp',
  testMatch: '**/*.e2e.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  outputDir: 'node_modules/.tmp/playwright-csp-results',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    browserName: 'chromium',
    locale: 'th-TH',
    actionTimeout: 15_000,
    trace: 'retain-on-failure',
  },
  webServer: {
    // builds first (serve.ts), so it takes longer than the dev server
    command: `node tests/e2e-csp/serve.ts ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
})
