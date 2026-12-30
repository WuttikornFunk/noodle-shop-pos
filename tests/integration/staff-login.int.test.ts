// T1.4 staff login against the LOCAL Supabase stack.
// Run: npm run test:integration
// Before: npm run db:reset && npm run dev:users (creates the accounts below).
//
// Each account gets its own client that keeps the session in memory only
// (persistSession: false), like separate devices that share nothing.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

const url = process.env.VITE_SUPABASE_URL ?? ''
const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? ''
const password = process.env.DEV_USER_PASSWORD ?? ''

const KITCHEN1 = 'noodle-shop+kitchen1@example.com'
const KITCHEN2 = 'noodle-shop+kitchen2@example.com'
const WAITER1 = 'noodle-shop+waiter1@example.com'
const MANAGER1 = 'noodle-shop+manager1@example.com'
const NOSTAFF = 'noodle-shop+nostaff@example.com'
const INACTIVE = 'noodle-shop+inactive@example.com'

const openClients: SupabaseClient[] = []

function newClient(): SupabaseClient {
  const client = createClient(url, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
  openClients.push(client)
  return client
}

async function signedInClient(email: string): Promise<SupabaseClient> {
  const client = newClient()
  const { data, error } = await client.auth.signInWithPassword({ email, password })
  expect(error, `sign-in error for ${email}`).toBeNull()
  expect(data.session, `session for ${email}`).not.toBeNull()
  return client
}

async function myRole(client: SupabaseClient): Promise<unknown> {
  const { data, error } = await client.rpc('my_role')
  expect(error).toBeNull()
  return data
}

beforeAll(() => {
  const missing = [
    ['VITE_SUPABASE_URL', url],
    ['VITE_SUPABASE_PUBLISHABLE_KEY', publishableKey],
    ['DEV_USER_PASSWORD', password],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name)
  if (missing.length > 0) {
    throw new Error(`Missing in .env: ${missing.join(', ')} (see .env.example)`)
  }
  const host = new URL(url).hostname
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(`Refusing to run: VITE_SUPABASE_URL host "${host}" is not local`)
  }
})

afterEach(async () => {
  // Drop in-memory sessions; 'local' does not call the server.
  await Promise.all(openClients.splice(0).map((c) => c.auth.signOut({ scope: 'local' })))
})

describe('D5 (a): every plus-address account logs in and gets its role from my_role()', () => {
  it.each([
    [KITCHEN1, 'kitchen'],
    [KITCHEN2, 'kitchen'],
    [WAITER1, 'waiter'],
    [MANAGER1, 'manager'],
  ])('%s -> %s', async (email, role) => {
    const client = await signedInClient(email)
    expect(await myRole(client)).toBe(role)
  })

  it('a staff user reads only their own staff row (display_name for the page header)', async () => {
    const client = await signedInClient(KITCHEN1)
    const { data, error } = await client.from('staff').select('display_name')
    expect(error).toBeNull()
    expect(data).toEqual([{ display_name: 'ครัว 1' }])
  })
})

describe('C13: two kitchen accounts at the same time on separate clients', () => {
  it('both are logged in with the kitchen role, and kitchen1 logging out leaves kitchen2 working', async () => {
    const [k1, k2] = await Promise.all([signedInClient(KITCHEN1), signedInClient(KITCHEN2)])

    const [role1, role2] = await Promise.all([myRole(k1), myRole(k2)])
    expect(role1).toBe('kitchen')
    expect(role2).toBe('kitchen')

    const { data: user1 } = await k1.auth.getUser()
    const { data: user2 } = await k2.auth.getUser()
    expect(user1.user?.email).toBe(KITCHEN1)
    expect(user2.user?.email).toBe(KITCHEN2)

    const { error: signOutError } = await k1.auth.signOut()
    expect(signOutError).toBeNull()
    const { data: after1 } = await k1.auth.getSession()
    expect(after1.session).toBeNull()

    expect(await myRole(k2)).toBe('kitchen')
    const { data: still2 } = await k2.auth.getUser()
    expect(still2.user?.email).toBe(KITCHEN2)
  })
})

describe('wrong password', () => {
  it('is rejected with no session', async () => {
    const client = newClient()
    const { data, error } = await client.auth.signInWithPassword({
      email: KITCHEN1,
      password: `${password}-wrong`,
    })
    expect(error).not.toBeNull()
    expect(error?.code).toBe('invalid_credentials')
    expect(data.session).toBeNull()
  })

  it('gives the same error for an unknown email (the UI cannot tell which field was wrong)', async () => {
    const client = newClient()
    const { error } = await client.auth.signInWithPassword({
      email: 'noodle-shop+nobody@example.com',
      password,
    })
    expect(error?.code).toBe('invalid_credentials')
  })
})

describe('logged in but not allowed to use the system', () => {
  it.each([
    [NOSTAFF, 'no staff row'],
    [INACTIVE, 'staff row with active = false'],
  ])('%s (%s) logs in, but my_role() is null', async (email) => {
    const client = await signedInClient(email)
    expect(await myRole(client)).toBeNull()
  })
})
