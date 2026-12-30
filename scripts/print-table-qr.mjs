// Prints the QR cards for the dine-in tables (T5.1).
// Run: npm run qr:print   (= node --env-file=.env scripts/print-table-qr.mjs)
//
// Logs in AS A MANAGER with the publishable key (normal login, RLS applies)
// and calls manager_get_table_tokens(). It never uses the Secret key: the
// database lets only an active manager read the tokens.
//
// Env (see .env.example):
//   VITE_SUPABASE_URL, VITE_SUPABASE_PUBLISHABLE_KEY  which Supabase project
//   QR_BASE_URL          site the QR links point to, e.g. https://shop.example
//                        -> each card links to {QR_BASE_URL}/t/{token}
//   QR_MANAGER_EMAIL, QR_MANAGER_PASSWORD  a manager account
// A variable set in the shell wins over the same name in .env.
//
// Output: out/qr-tables.html, an A4 page ready to print (QR codes are inline
// SVG; nothing is loaded from the internet). out/ is in .gitignore.
// THE FILE CONTAINS THE TABLE TOKENS: anyone with it can order for any
// table. Print it, then delete it. If a card is lost or photographed, a
// manager replaces that table's token (manager_rotate_table_token) and
// prints again.
//
// Never prints the password or any token.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { renderSVG } from 'uqr';
import { buildTableUrl } from '../src/lib/table-url.ts';

const REQUIRED = [
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_PUBLISHABLE_KEY',
  'QR_BASE_URL',
  'QR_MANAGER_EMAIL',
  'QR_MANAGER_PASSWORD',
];

const OUT_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'out', 'qr-tables.html');

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// A Secret key (or a legacy service_role JWT) must never be used here.
function looksLikeSecretKey(key) {
  if (key.startsWith('sb_secret_')) return true;
  const parts = key.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      return payload?.role === 'service_role';
    } catch {
      return false;
    }
  }
  return false;
}

function renderPage(cards) {
  const cardHtml = cards
    .map(
      ({ name, svg }) => `
    <section class="card">
      <h1 class="name">${escapeHtml(name)}</h1>
      <div class="qr">${svg}</div>
      <p class="hint">สแกนเพื่อสั่งอาหาร</p>
    </section>`,
    )
    .join('');

  return `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>QR โต๊ะ</title>
<style>
  @page { size: A4 portrait; margin: 10mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: #fff; color: #000; }
  body { font-family: "Sarabun", "Noto Sans Thai", "Leelawadee UI", "Tahoma", sans-serif; }
  .sheet {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 6mm;
    width: 190mm;
    margin: 0 auto;
  }
  .card {
    height: 88mm;
    border: 0.4mm dashed #888;
    border-radius: 3mm;
    padding: 4mm;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: space-between;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .name { margin: 0; font-size: 13mm; line-height: 1.1; font-weight: 700; text-align: center; }
  .qr { width: 56mm; height: 56mm; }
  .qr svg { width: 100%; height: 100%; display: block; }
  .hint { margin: 0; font-size: 6mm; font-weight: 600; }
  @media screen { body { padding: 10mm 0; background: #eee; } .sheet { background: #fff; padding: 6mm; } }
</style>
</head>
<body>
<main class="sheet">${cardHtml}
</main>
</body>
</html>
`;
}

async function main() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`FAIL missing env var(s): ${missing.join(', ')} (see .env.example)`);
    return false;
  }

  const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (looksLikeSecretKey(key)) {
    console.error('FAIL VITE_SUPABASE_PUBLISHABLE_KEY holds a Secret / service_role key. Use the Publishable key; this script must log in as a manager.');
    return false;
  }

  const baseUrl = process.env.QR_BASE_URL;
  try {
    // Check the base once with a dummy token, before logging in.
    buildTableUrl(baseUrl, '0'.repeat(32));
  } catch (error) {
    console.error(`FAIL QR_BASE_URL: ${error.message}`);
    return false;
  }

  const supabase = createClient(process.env.VITE_SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const { error: loginError } = await supabase.auth.signInWithPassword({
    email: process.env.QR_MANAGER_EMAIL,
    password: process.env.QR_MANAGER_PASSWORD,
  });
  if (loginError) {
    console.error(`FAIL could not log in as QR_MANAGER_EMAIL (${loginError.code ?? loginError.message})`);
    return false;
  }

  try {
    const { data, error } = await supabase.rpc('manager_get_table_tokens');
    if (error) {
      const why = error.message === 'staff_not_allowed' ? 'staff_not_allowed: the account is not an active manager' : (error.code ?? error.message);
      console.error(`FAIL manager_get_table_tokens (${why})`);
      return false;
    }
    if (!Array.isArray(data) || data.length === 0) {
      console.error('FAIL no active dine-in tables with a token');
      return false;
    }

    const cards = data.map((row) => ({
      name: row.table_name,
      svg: renderSVG(buildTableUrl(baseUrl, row.token), { ecc: 'M', border: 2 }),
    }));

    await mkdir(dirname(OUT_FILE), { recursive: true });
    await writeFile(OUT_FILE, renderPage(cards), 'utf8');

    console.log(`OK   ${cards.length} card(s): ${data.map((row) => row.table_name).join(', ')}`);
    console.log(`OK   links look like ${baseUrl.replace(/\/+$/, '')}/t/<token>`);
    console.log(`OK   wrote ${OUT_FILE}`);
    console.log('NOTE this file contains the table tokens: print it, then delete it. Never commit or share it.');
    return true;
  } finally {
    await supabase.auth.signOut();
  }
}

// Set exitCode instead of calling process.exit(): exiting while fetch sockets
// are still closing crashes Node on Windows (libuv assertion in async.c).
main().then(
  (ok) => {
    process.exitCode = ok ? 0 : 1;
  },
  (error) => {
    console.error(`FAIL ${error?.message ?? error}`);
    process.exitCode = 1;
  },
);
