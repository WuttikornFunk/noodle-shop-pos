// Checks that public sign-up is closed on the local Supabase Auth (T1.3, D5 b).
// Run: npm run auth:check   (= node --env-file=.env scripts/check-signup.mjs)
// Sends one sign-up request with a throw-away test email.
//   OK   -> Auth rejected it because sign-ups are disabled.
//   FAIL -> the sign-up was accepted (a user was created: run npm run db:reset
//           to remove it), or Auth answered something unexpected.
// Never prints key values.

const REQUIRED = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY'];

const missing = REQUIRED.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`FAIL missing env var(s): ${missing.join(', ')} (copy .env.example to .env and fill from: npm run db:status)`);
  process.exit(1);
}

const url = process.env.VITE_SUPABASE_URL.replace(/\/+$/, '');
const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;

const email = `signup-check+${Date.now()}@example.com`;
const password = `Chk-${crypto.randomUUID()}`;

let failed = true;
try {
  const res = await fetch(`${url}/auth/v1/signup`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => ({}));
  const code = body.error_code ?? body.code ?? '-';

  if (res.ok) {
    console.error(`FAIL sign-up accepted for ${email} (HTTP ${res.status}) — public sign-up is OPEN. Set enable_signup = false in supabase/config.toml, restart (npm run db:stop && npm run db:start), then npm run db:reset to remove the test user.`);
  } else if (code === 'signup_disabled') {
    console.log(`OK   sign-up rejected (HTTP ${res.status}, ${code})`);
    failed = false;
  } else {
    console.error(`FAIL unexpected response (HTTP ${res.status}, ${code}) — sign-up was not accepted, but not because it is disabled`);
  }
} catch (err) {
  console.error(`FAIL no response from ${url}/auth/v1/signup (${err.cause?.code ?? err.message}) — is the stack running? npm run db:start`);
}

// Set exitCode instead of calling process.exit(): exiting while fetch sockets
// are closing aborts Node on Windows (libuv assertion in src\win\async.c).
process.exitCode = failed ? 1 : 0;
