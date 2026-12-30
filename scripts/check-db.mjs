// Checks that the local Supabase stack is reachable with the values in .env.
// Run: npm run db:check   (= node --env-file=.env scripts/check-db.mjs)
// Never prints key values.

const REQUIRED = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY'];

const missing = REQUIRED.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`FAIL missing env var(s): ${missing.join(', ')} (copy .env.example to .env and fill from: npm run db:status)`);
  process.exit(1);
}

const url = process.env.VITE_SUPABASE_URL.replace(/\/+$/, '');
const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const headers = { apikey: key, Authorization: `Bearer ${key}` };

// 1) REST (PostgREST) answers at the configured URL.
// 2) The key is accepted. The local REST gateway answers 200 even for a wrong
//    key, so key validity is checked on Storage, which rejects bad keys.
const checks = [
  { name: 'REST', path: '/rest/v1/' },
  { name: 'key', path: '/storage/v1/bucket' },
];

let failed = false;
for (const check of checks) {
  try {
    const res = await fetch(url + check.path, { headers });
    await res.arrayBuffer(); // drain body so the socket closes cleanly
    const status = `${check.name} ${check.path} HTTP ${res.status}`;
    if (res.ok) {
      console.log(`OK   ${status}`);
    } else {
      console.error(`FAIL ${status}`);
      failed = true;
    }
  } catch (err) {
    console.error(`FAIL ${check.name} ${check.path} no response (${err.cause?.code ?? err.message}) — is the stack running? npm run db:start`);
    failed = true;
  }
}

// Set exitCode instead of calling process.exit(): exiting while fetch sockets
// are closing aborts Node on Windows (libuv assertion in src\win\async.c).
process.exitCode = failed ? 1 : 0;
