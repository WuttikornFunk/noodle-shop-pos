// T7.6 (part 1): no PromptPay / bank number but the fake ones in the files git
// sees (tracked, plus untracked files that are not ignored, so a new file is
// checked before it is committed). Run with npm test.
//
// The shop's real number lives only in the production database (set by hand).
// Everywhere else only these three fake numbers may
// appear (decided in T3.7-T3.8 and T7.6):
//   0000000000      mobile
//   1234567890123   13-digit id
//   0123456789012   13-digit id with a leading zero
// plus the forms made from them (the mobile as sent in a QR, 0066 + 9 digits;
// "+66" + 9 digits as a malformed test input).
//
// What is looked for, in every text file:
//   - a run of exactly 10 digits starting with 0, or exactly 13 digits (not
//     part of a longer run of digits or letters: uuids, hex and timestamps of
//     other lengths do not match)
//   - the same numbers written with dashes, spaces or dots, and +66 forms
//   - inside an EMV payload ("000201..."), the PromptPay recipient of tag 29
// A failure prints the file, the line and the number of digits, NEVER the
// number itself (the output may end up in a CI log).
//
// This checks the files as they are now, not the git history (T9.2).

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const FAKE = new Set(['0000000000', '1234567890123', '0123456789012'])
// Made from the fake mobile: as sent in the QR (0066 + 9 digits) and as "+66".
const FAKE_FORMS = new Set(['0066000000000', '66000000000'])

// Numbers that were in git before T7.6 and are not PromptPay numbers. Kept
// by hash so this file adds no number of its own. Each entry: the files it
// may appear in, and why.
const OLDER_DUMMIES: { sha256: string; files: string[]; why: string }[] = [
  {
    sha256: '9cb4de460569edf9',
    files: ['supabase/tests/database/05_tables_bills_test.sql', 'supabase/tests/database/21_waiter_reads_test.sql'],
    why: 'dummy customer phone in a takeaway customer_label (T4.1, T7.1 tests)',
  },
  {
    sha256: 'ba1afca059d0bb2e',
    files: ['supabase/tests/database/20_column_privileges_test.sql'],
    why: 'dummy customer phone in a takeaway customer_label (T4.4 test)',
  },
]

const BINARY = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|otf|pdf|zip)$/i
const NUMBER_PATTERNS = [
  /(?<![0-9A-Za-z])0[0-9]{9}(?![0-9A-Za-z])/g, // mobile
  /(?<![0-9A-Za-z])[0-9]{13}(?![0-9A-Za-z])/g, // 13-digit id, 0066 + 9
  /(?<![0-9A-Za-z])0[0-9]{1,2}[- .][0-9]{3}[- .]?[0-9]{4}(?![0-9A-Za-z])/g, // 0xx-xxx-xxxx
  /(?<![0-9A-Za-z])[0-9][- ][0-9]{4}[- ][0-9]{5}[- ][0-9]{2}[- ][0-9](?![0-9A-Za-z])/g, // 1-2345-67890-12-3
  /\+66[- ]?[0-9]{1,2}[- ]?[0-9]{3}[- ]?[0-9]{4}/g, // +66 ...
]
// An EMV QR payload; its tag 29 recipient (sub-tag 01 mobile or 02 id, 13 characters).
const PAYLOAD = /000201[0-9A-Z.]*6304[0-9A-F]{4}/g
const TAG29_RECIPIENT = /29\d\d0016A0000006770101110[12]13(\d{13})/

function shortHash(digits: string): string {
  return createHash('sha256').update(digits).digest('hex').slice(0, 16)
}

function allowed(digits: string, file: string): boolean {
  if (FAKE.has(digits) || FAKE_FORMS.has(digits)) return true
  const h = shortHash(digits)
  return OLDER_DUMMIES.some((d) => d.sha256 === h && d.files.includes(file))
}

function gitFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
}

/** Every number-like string that is not allowed, as "file:line (n digits)". */
function findings(file: string, text: string): string[] {
  const out: string[] = []
  text.split('\n').forEach((raw, i) => {
    let line = raw
    for (const payload of raw.match(PAYLOAD) ?? []) {
      const r = TAG29_RECIPIENT.exec(payload)
      if (r && !allowed(r[1], file)) out.push(`${file}:${i + 1} (QR payload recipient, ${r[1].length} digits)`)
      line = line.replace(payload, ' ')
    }
    for (const pattern of NUMBER_PATTERNS) {
      for (const m of line.matchAll(pattern)) {
        const digits = m[0].replace(/[^0-9]/g, '')
        if (!allowed(digits, file)) out.push(`${file}:${i + 1} (${digits.length} digits)`)
      }
    }
  })
  return out
}

describe('no real PromptPay number in the files git sees (T7.6)', () => {
  it('every number-like string is a fake one, a form of it, or a listed older dummy', () => {
    const files = gitFiles().filter((f) => !BINARY.test(f))
    expect(files.length).toBeGreaterThan(100)
    const found: string[] = []
    for (const file of files) {
      let text: string
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        continue // listed by git but deleted in the working tree
      }
      found.push(...findings(file, text))
    }
    expect(found).toEqual([])
  }, 30_000)

  it('the listed older dummies are still where they are said to be (the list does not go stale)', () => {
    for (const d of OLDER_DUMMIES) {
      for (const file of d.files) {
        const text = readFileSync(file, 'utf8')
        const hashes = new Set(
          NUMBER_PATTERNS.flatMap((p) => [...text.matchAll(p)].map((m) => shortHash(m[0].replace(/[^0-9]/g, '')))),
        )
        expect(hashes.has(d.sha256), `${file}: ${d.why}`).toBe(true)
      }
    }
  })

  // The checker itself, on made-up text (built at run time from digits that
  // are not written out here as a number).
  it('catches a number that is not fake, in every written form, without printing it', () => {
    const n = ['08', '9', '7', '6', '5', '4', '3', '2', '1'].join('') // 10 digits, made up
    const id = ['3', '1', '0', '0', '2', '0', '0', '3', '4', '5', '6', '7', '8'].join('') // 13 digits, made up
    const samples = [
      `x ${n} y`,
      `'${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}'`,
      `${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`,
      `+66${n.slice(1)}`,
      `id=${id};`,
      `${id[0]}-${id.slice(1, 5)}-${id.slice(5, 10)}-${id.slice(10, 12)}-${id[12]}`,
    ]
    for (const s of samples) {
      const f = findings('sample.ts', s)
      expect(f, s.replace(/[0-9]/g, '#')).toHaveLength(1)
      expect(f[0]).not.toContain(n)
      expect(f[0]).not.toContain(id)
    }
    const qr = '00020101021229370016A000000677010111' // up to the tag 29 sub-tag
    const tail = ['5802TH', '530376', '454041.00', '6304', 'ABCD'].join('')
    expect(findings('sample.ts', `'${qr}0213${id}${tail}'`)).toHaveLength(1)
  })

  it('lets the fake numbers, their forms, uuids and longer runs through', () => {
    const ok = [
      "('mobile', '0000000000')",
      "'1234567890123', '0123456789012'",
      '000-000-0000 / +66000000000 / 1-2345-67890-12-3',
      '0066000000000',
      "'76000000-0000-0000-0000-000000000001'",
      '20261129100000_shop_settings.sql',
      '00020101021229370016A000000677010111011300660000000005802TH530376454041.0063046314',
    ]
    for (const s of ok) expect(findings('sample.ts', s), s).toEqual([])
  })
})
