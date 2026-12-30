// T3.8: one real bank-app scan of our PromptPay QR (run by the project owner).
// Run in your own terminal (not through any tool that keeps a log of the
// output):
//   node scripts/promptpay-scan-check.mjs
//
// Asks for the recipient type and number at the keyboard. The number is never
// shown: each key prints "*". It is not taken from arguments or env, so it
// stays out of shell history and files. The amount is fixed at 1 baht.
// Prints the QR as text blocks (uqr renderUnicodeCompact: two modules per
// character cell, so the image is square); the digits themselves are never
// printed. Writes no file. After you press Enter the screen and its
// scrollback are cleared.
//
// Terminal: dark background with light text (the usual setting). The light
// blocks are the light part of the QR, so on a light background the image is
// inverted and will not scan: switch to a dark background first. Make the
// window at least 50 columns wide; never narrow it until lines wrap. No need
// to zoom out. If the phone camera does not pick it up, move back from the
// screen a little or change the screen brightness.
//
// Scan it with the bank app and check that the amount is 1.00 baht and the
// name is right. You may cancel without paying. No screenshot or photo of the
// screen. Record only the date, the bank app, the recipient type and
// "amount and name correct" in your own notes, never the number.

import { renderUnicodeCompact } from 'uqr';
import { promptPayPayload } from '../src/lib/promptpay.ts';

const AMOUNT_BAHT = 1;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

if (process.argv.length > 2) fail('This script takes no arguments. Type the number when it asks.');
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  fail('Run this in an interactive terminal (stdin and stdout must be a TTY).');
}

// Reads one line. With hidden = true, echoes "*" per character instead of
// the character. Ctrl+C quits.
function ask(prompt, hidden) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let text = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\r' || ch === '\n') {
          stdin.removeListener('data', onData);
          stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write('\n');
          resolve(text);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (text.length > 0) {
            text = text.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        text += ch;
        process.stdout.write(hidden ? '*' : ch);
      }
    };
    stdin.on('data', onData);
  });
}

const kindAnswer = await ask('Recipient type: 1 = mobile (10 digits), 2 = 13-digit ID: ', false);
const kind = kindAnswer.trim() === '1' ? 'mobile' : kindAnswer.trim() === '2' ? 'nationalId' : null;
if (kind === null) fail('Type 1 or 2.');

let value = await ask('Number, digits only (hidden): ', true);
const result = promptPayPayload({ kind, value }, AMOUNT_BAHT);
value = '';
if (!result.ok) fail(`Not accepted: ${result.error}. Nothing was shown.`);

// Each line below is under 50 characters, so a 50-column window shows it
// without wrapping.
process.stdout.write(
  [
    '',
    'Scan with the bank app.',
    `Expect ${AMOUNT_BAHT}.00 baht and the right name.`,
    '',
    'Needs a dark background with light text.',
    'On a light background the QR is inverted:',
    'switch to a dark background first.',
    'Window at least 50 columns wide; never so',
    'narrow that lines wrap. No need to zoom out.',
    'If the camera does not pick it up, move back',
    'a little or change the screen brightness.',
    '',
    '',
  ].join('\n'),
);
process.stdout.write(renderUnicodeCompact(result.payload, { border: 2 }));
process.stdout.write('\n\nNo screenshot.\nPress Enter to clear the screen and quit.\n');
await ask('', true);
// Clear the screen and the scrollback, then move the cursor home.
process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
process.stdout.write('Cleared. Close this terminal window too.\n');
