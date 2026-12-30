// Creates the local test staff accounts (T1.4). LOCAL SUPABASE ONLY.
// Run: npm run dev:users   (= node --env-file=.env scripts/create-dev-users.mjs)
// Before: npm run db:start (and npm run db:reset for a clean database).
//
// Uses SUPABASE_SECRET_KEY (the local "Secret" key from npm run db:status).
// That key bypasses RLS: it is read here, in Node, and must never be in a
// VITE_* variable or in frontend code.
//
// Safe to run again: existing users are not created twice (their password is
// reset to DEV_USER_PASSWORD and their staff row is set to the values below).
// Never prints key or password values.
//
// Real accounts are NOT made with this script: the developer creates them in
// the Supabase dashboard (D5).

import { createClient } from '@supabase/supabase-js';

const REQUIRED = ['VITE_SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'DEV_USER_PASSWORD'];

// staff: null = auth user with no staff row (not staff).
const USERS = [
  { email: 'noodle-shop+kitchen1@example.com', staff: { role: 'kitchen', display_name: 'ครัว 1', active: true } },
  { email: 'noodle-shop+kitchen2@example.com', staff: { role: 'kitchen', display_name: 'ครัว 2', active: true } },
  { email: 'noodle-shop+waiter1@example.com', staff: { role: 'waiter', display_name: 'เด็กเสิร์ฟ 1', active: true } },
  { email: 'noodle-shop+manager1@example.com', staff: { role: 'manager', display_name: 'ผู้จัดการ 1', active: true } },
  { email: 'noodle-shop+nostaff@example.com', staff: null },
  { email: 'noodle-shop+inactive@example.com', staff: { role: 'kitchen', display_name: 'ครัว (ปิดบัญชี)', active: false } },
];

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

async function main() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`FAIL missing env var(s): ${missing.join(', ')} (see .env.example; SUPABASE_SECRET_KEY = "Secret" from npm run db:status)`);
    return false;
  }

  const leaked = Object.entries(process.env)
    .filter(([name, value]) => name.startsWith('VITE_') && (value === process.env.SUPABASE_SECRET_KEY || value?.startsWith('sb_secret_')))
    .map(([name]) => name);
  if (leaked.length > 0) {
    console.error(`FAIL the Secret key is in ${leaked.join(', ')} — remove it: VITE_* is bundled into the web app`);
    return false;
  }

  let host;
  try {
    host = new URL(process.env.VITE_SUPABASE_URL).hostname;
  } catch {
    console.error('FAIL VITE_SUPABASE_URL is not a valid URL');
    return false;
  }
  if (!LOCAL_HOSTS.has(host)) {
    console.error(`FAIL refusing to run: VITE_SUPABASE_URL host is "${host}", not localhost or 127.0.0.1. This script is for the local Supabase only (never the cloud project).`);
    return false;
  }

  const admin = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const password = process.env.DEV_USER_PASSWORD;

  const { data: list, error: listError } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (listError) {
    console.error(`FAIL could not list users (${listError.code ?? listError.message}) — is the stack running (npm run db:start) and is SUPABASE_SECRET_KEY the local "Secret" key?`);
    return false;
  }
  const existing = new Map(list.users.map((u) => [u.email, u.id]));

  let ok = true;
  for (const { email, staff } of USERS) {
    let userId = existing.get(email);
    let action;

    if (userId) {
      const { error } = await admin.auth.admin.updateUserById(userId, { password, email_confirm: true });
      if (error) {
        console.error(`FAIL ${email}: could not reset password (${error.code ?? error.message})`);
        ok = false;
        continue;
      }
      action = 'exists';
    } else {
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error) {
        console.error(`FAIL ${email}: could not create user (${error.code ?? error.message})`);
        ok = false;
        continue;
      }
      userId = data.user.id;
      action = 'created';
    }

    if (staff) {
      const { error } = await admin.from('staff').upsert({ user_id: userId, ...staff }, { onConflict: 'user_id' });
      if (error) {
        console.error(`FAIL ${email}: could not write staff row (${error.code ?? error.message})`);
        ok = false;
        continue;
      }
      console.log(`OK   ${email} (${action}) staff: ${staff.role}${staff.active ? '' : ', inactive'}`);
    } else {
      const { error } = await admin.from('staff').delete().eq('user_id', userId);
      if (error) {
        console.error(`FAIL ${email}: could not remove staff row (${error.code ?? error.message})`);
        ok = false;
        continue;
      }
      console.log(`OK   ${email} (${action}) no staff row`);
    }
  }
  return ok;
}

// Set exitCode instead of calling process.exit(): exiting while fetch sockets
// are closing aborts Node on Windows (libuv assertion in src\win\async.c).
main().then(
  (ok) => {
    process.exitCode = ok ? 0 : 1;
  },
  (err) => {
    console.error(`FAIL ${err.cause?.code ?? err.message}`);
    process.exitCode = 1;
  },
);
