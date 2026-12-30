import { loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'

// Integration tests against the LOCAL Supabase stack (T1.4).
// Run: npm run test:integration
// Before: npm run db:start, npm run db:reset, npm run dev:users
// Not part of npm test / CI "check".
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.int.test.ts'],
    // Only what the tests use, from .env, into process.env of the test
    // workers: VITE_SUPABASE_URL, VITE_SUPABASE_PUBLISHABLE_KEY,
    // DEV_USER_PASSWORD, SUPABASE_DB_URL (local Postgres, for the two-connection
    // race test). The login tests log in as normal users with the
    // Publishable key; SUPABASE_SECRET_KEY is deliberately not loaded.
    env: loadEnv('development', process.cwd(), ['VITE_SUPABASE_', 'DEV_USER_PASSWORD', 'SUPABASE_DB_URL']),
    // One shared database: run files one after another.
    fileParallelism: false,
  },
})
