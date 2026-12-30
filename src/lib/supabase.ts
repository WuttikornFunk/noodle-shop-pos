import { createClient } from '@supabase/supabase-js'

// Browser Supabase client. Only browser-safe values: the project URL and the
// Publishable key. Never put the Secret key (sb_secret_...) or service_role
// key in a VITE_* variable or in this file: VITE_* values are bundled into
// the files sent to the browser.

function requireEnv(name: 'VITE_SUPABASE_URL' | 'VITE_SUPABASE_PUBLISHABLE_KEY'): string {
  const value = import.meta.env[name]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      `Missing environment variable ${name}. Copy .env.example to .env and fill it from: npm run db:status`,
    )
  }
  return value
}

export const supabase = createClient(
  requireEnv('VITE_SUPABASE_URL'),
  requireEnv('VITE_SUPABASE_PUBLISHABLE_KEY'),
  {
    auth: {
      // D5: the device remembers the login. These are already the defaults in
      // @supabase/auth-js 2.119.0 (persistSession: true, storage = the
      // browser's localStorage); set explicitly so the intent is visible.
      persistSession: true,
      autoRefreshToken: true,
    },
  },
)
