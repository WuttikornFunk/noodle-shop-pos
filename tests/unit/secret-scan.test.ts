// T9.2 part B1: the secret scanner (scripts/secret-scan-core.ts, run by
// scripts/secret-scan.mjs, npm run secrets:scan). It COUNTS: its output holds
// numbers, file names, line numbers and commit ids, never a matched value.
//
// Every "secret" here is made up while the test runs (parts joined in code), so
// this file holds no secret-shaped text and no run of digits of its own. The
// runner test works in a throw-away git repository under the OS temp folder.

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ALLOWED_NUMBERS,
  Aggregator,
  PatchScanner,
  formatReport,
  parseAllowlist,
  scanLine,
  scanText,
  type Coverage,
  type Located,
} from '../../scripts/secret-scan-core.ts'

// --- made-up values (never written as literals) ---------------------------
const SECRET_KEY = 'sb_' + 'secret_' + 'Zq9Xw8Vu7Ts6Rp5On4Mm'
const PUBLISHABLE_KEY = 'sb_' + 'publishable_' + 'Zq9Xw8Vu7Ts6Rp5On4Mm'
const JWT = 'ey' + 'J' + 'hbGciOiJIUzI1NiJ9' + '.' + 'eyJyb2xlIjoiYW5vbiJ9' + '.' + 'c2lnbmF0dXJlc2lnbmF0dXJl'
const CONN = 'postgres' + '://' + 'appuser' + ':' + 'hunter22pw' + '@' + 'db.example.invalid:5432/postgres'
const PRIVATE_KEY_LINE = '-----BEGIN ' + 'RSA PRIVATE ' + 'KEY-----'
const ACCESS_TOKEN = 'sb' + 'p_' + 'a'.repeat(24)
const GH_TOKEN = 'gh' + 'p_' + 'b'.repeat(36)
const PASSWORD_VALUE = 'Tr0ub4dor' + 'Zz'
const TEN = '0' + '7'.repeat(9) // 10 digits, starts with 0, not on the allowlist
const THIRTEEN = '8'.repeat(13) // 13 digits, not on the allowlist

const SOH = '\x01'
const STX = '\x02'
const ETX = '\x03'
const sha = (c: string) => c.repeat(40)

function ids(line: string) {
  return scanLine(line).map((f) => `${f.kind}:${f.id}${f.allowed === undefined ? '' : f.allowed ? ':allowed' : ':other'}`)
}

describe('scanLine: patterns', () => {
  it.each([
    [`key ${SECRET_KEY}`, 'secret:supabase_secret_key'],
    [`key ${JWT}`, 'secret:jwt'],
    [`url ${CONN}`, 'secret:connection_string_password'],
    [PRIVATE_KEY_LINE, 'secret:private_key_block'],
    [`token ${ACCESS_TOKEN}`, 'secret:supabase_access_token'],
    [`token ${GH_TOKEN}`, 'secret:github_token'],
    [`key ${PUBLISHABLE_KEY}`, 'info:supabase_publishable_key'],
  ])('finds %#', (line, expected) => {
    expect(ids(line)).toContain(expected)
  })

  it('returns no text: a finding holds only names, flags and a column', () => {
    const findings = scanLine(`DEV_USER_PASSWORD=${PASSWORD_VALUE} ${SECRET_KEY} ${TEN}`)
    expect(findings.length).toBeGreaterThanOrEqual(3)
    const dump = JSON.stringify(findings)
    for (const value of [PASSWORD_VALUE, SECRET_KEY, TEN]) expect(dump).not.toContain(value)
  })

  it('finds nothing in ordinary text', () => {
    expect(scanLine('const sb = createClient(url, publishableKey) // service_role is never used here')).toEqual([])
    expect(scanLine('')).toEqual([])
  })
})

describe('scanLine: assignments', () => {
  it('a literal value is a secret; a variable or placeholder is only a reference', () => {
    expect(ids(`DEV_USER_PASSWORD=${PASSWORD_VALUE}`)).toEqual(['secret:assigned_value'])
    expect(ids(`  SUPABASE_SECRET_KEY: "${PASSWORD_VALUE}"`)).toEqual(['secret:assigned_value'])
    expect(ids('echo "DEV_USER_PASSWORD=$password"')).toEqual(['reference:assigned_value'])
    expect(ids('echo "SUPABASE_DB_URL=${db_url}"')).toEqual(['reference:assigned_value'])
    expect(ids('SUPABASE_SECRET_KEY=<paste from supabase status>')).toEqual(['reference:assigned_value'])
    expect(ids('QR_MANAGER_PASSWORD=process.env.QR_PW')).toEqual(['reference:assigned_value'])
  })

  it('an empty value, as in .env.example, is nothing', () => {
    expect(ids('DEV_USER_PASSWORD' + '=')).toEqual([])
    expect(ids('SUPABASE_DB_URL=  # fill in')).toEqual([])
  })
})

describe('scanLine: 10- and 13-digit numbers', () => {
  it('the three fake numbers are on the allowlist, anything else is not', () => {
    expect([...ALLOWED_NUMBERS].sort()).toEqual(['0000000000', '0123456789012', '1234567890123'])
    expect(ids(`a ${ALLOWED_NUMBERS[0]} b`)).toEqual(['number:digits10:allowed'])
    expect(ids(`a ${ALLOWED_NUMBERS[1]} b`)).toEqual(['number:digits13:allowed'])
    expect(ids(`a ${ALLOWED_NUMBERS[2]} b`)).toEqual(['number:digits13:allowed'])
    expect(ids(`a ${TEN} b`)).toEqual(['number:digits10:other'])
    expect(ids(`a ${THIRTEEN} b`)).toEqual(['number:digits13:other'])
  })

  it('counts every number on a line, and keeps the kinds apart', () => {
    expect(ids(`${TEN},${THIRTEEN},${ALLOWED_NUMBERS[0]}`)).toEqual([
      'number:digits10:other',
      'number:digits13:other',
      'number:digits10:allowed',
    ])
  })

  it('does not match part of a longer run, or digits next to letters', () => {
    expect(ids('7'.repeat(14))).toEqual([])
    expect(ids('7'.repeat(11))).toEqual([])
    expect(ids('7'.repeat(10))).toEqual([]) // 10 digits not starting with 0
    expect(ids(`x${TEN}`)).toEqual([])
    expect(ids(`${THIRTEEN}z`)).toEqual([])
  })
})

describe('scanText: positions inside a text (PR and issue text)', () => {
  it('gives the line inside the text, and no value', () => {
    const found = scanText(['first', `second ${SECRET_KEY}`, '', `fourth ${TEN}`].join('\n'))
    expect(found.map((f) => [f.id, f.line])).toEqual([
      ['supabase_secret_key', 2],
      ['digits10', 4],
    ])
    expect(JSON.stringify(found)).not.toContain(SECRET_KEY)
  })

  it('handles CRLF', () => {
    expect(scanText(`a\r\n${SECRET_KEY}\r\n`).map((f) => f.line)).toEqual([2])
  })
})

describe('PatchScanner: git log -p', () => {
  function run(lines: string[]) {
    const found: Located[] = []
    const scanner = new PatchScanner((f) => found.push(f))
    for (const line of lines) scanner.feed(line)
    scanner.finish()
    return { found, scanner }
  }

  it('reports added lines with file, new line number and commit; removed lines are not scanned', () => {
    const { found, scanner } = run([
      `${SOH}${sha('a')}${STX}fix: a note`,
      'second message line',
      ETX,
      '',
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,4 @@',
      ' context line',
      `-removed ${SECRET_KEY}`,
      `+added ${SECRET_KEY}`,
      ' context again',
      `+last ${TEN}`,
      '\\ No newline at end of file',
    ])
    expect(found.map((f) => [f.id, f.source, f.file, f.line, f.commit])).toEqual([
      ['supabase_secret_key', 'diff', 'src/a.ts', 2, sha('a')],
      ['digits10', 'diff', 'src/a.ts', 4, sha('a')],
    ])
    expect(scanner.stats.commits).toBe(1)
    expect(JSON.stringify(found)).not.toContain(SECRET_KEY)
  })

  it('numbers lines by each hunk header, over several hunks and files', () => {
    const { found } = run([
      `${SOH}${sha('b')}${STX}msg`,
      ETX,
      '',
      'diff --git a/one.txt b/one.txt',
      '--- a/one.txt',
      '+++ b/one.txt',
      '@@ -10,2 +20,3 @@ heading',
      ' keep',
      `+${SECRET_KEY}`,
      ' keep',
      '@@ -40,1 +60,2 @@',
      ' keep',
      `+${SECRET_KEY}`,
      'diff --git a/two.txt b/two.txt',
      '--- /dev/null',
      '+++ b/two.txt',
      '@@ -0,0 +1,1 @@',
      `+${SECRET_KEY}`,
    ])
    expect(found.map((f) => [f.file, f.line])).toEqual([
      ['one.txt', 21],
      ['one.txt', 61],
      ['two.txt', 1],
    ])
  })

  it('a deleted file adds nothing, and an added line that looks like a header is content', () => {
    const { found } = run([
      `${SOH}${sha('c')}${STX}msg`,
      ETX,
      '',
      'diff --git a/gone.txt b/gone.txt',
      'deleted file mode 100644',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      `-${SECRET_KEY}`,
      'diff --git a/x.md b/x.md',
      '--- a/x.md',
      '+++ b/x.md',
      '@@ -1,1 +1,2 @@',
      ' top',
      `+++ ${SECRET_KEY}`,
    ])
    expect(found.map((f) => [f.file, f.line])).toEqual([['x.md', 2]])
  })

  it('scans the commit message, and counts binary diffs', () => {
    const { found, scanner } = run([
      `${SOH}${sha('d')}${STX}subject`,
      '',
      `body ${SECRET_KEY}`,
      ETX,
      '',
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
    ])
    expect(found.map((f) => [f.id, f.source, f.commit, f.line, f.file])).toEqual([
      ['supabase_secret_key', 'message', sha('d'), 3, undefined],
    ])
    expect(scanner.stats.binaryDiffs).toBe(1)
  })

  it('combined diff of a merge: only lines new to every parent are scanned', () => {
    const { found } = run([
      `${SOH}${sha('e')}${STX}Merge`,
      ETX,
      '',
      'diff --cc f.txt',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@@ -1,2 -1,2 +1,4 @@@',
      '  same',
      `++new in the merge ${SECRET_KEY}`,
      ` +only the second parent ${SECRET_KEY}`,
      `- gone from the first parent ${SECRET_KEY}`,
      `++ another ${SECRET_KEY}`,
    ])
    expect(found.map((f) => [f.file, f.line])).toEqual([
      ['f.txt', 2],
      ['f.txt', 4],
    ])
  })

  it('flags a file name that must never be tracked, but not .env.example', () => {
    const { found } = run([
      `${SOH}${sha('f')}${STX}msg`,
      ETX,
      '',
      'diff --git a/.env b/.env',
      '--- /dev/null',
      '+++ b/.env',
      '@@ -0,0 +1,1 @@',
      '+X=1',
      'diff --git a/.env.example b/.env.example',
      '--- /dev/null',
      '+++ b/.env.example',
      '@@ -0,0 +1,1 @@',
      '+X=',
      'diff --git a/out/qr-tables.html b/out/qr-tables.html',
      '--- /dev/null',
      '+++ b/out/qr-tables.html',
      '@@ -0,0 +1,1 @@',
      '+<p>',
    ])
    expect(found.map((f) => [f.id, f.file])).toEqual([
      ['risky_file_name', '.env'],
      ['risky_file_name', 'out/qr-tables.html'],
    ])
  })
})

function located(partial: Partial<Located> & Pick<Located, 'id' | 'kind'>): Located {
  return { source: 'diff', file: 'a.ts', line: 1, commit: sha('1'), ...partial }
}

const COVERAGE: Coverage = {
  commits: 3,
  refs: 2,
  shallow: false,
  mergeCommits: 1,
  binaryDiffs: 0,
  unreachableObjects: 0,
  github: [{ name: 'issues and PRs', scanned: 4 }],
  notScanned: ['Actions logs', 'Discussions'],
}

describe('Aggregator and report', () => {
  it('groups by pattern and file, and the report prints positions, never text', () => {
    const agg = new Aggregator()
    agg.add(located({ id: 'supabase_secret_key', kind: 'secret', file: 'x/y.ts', line: 7, commit: sha('2') }))
    agg.add(located({ id: 'supabase_secret_key', kind: 'secret', file: 'x/y.ts', line: 9, commit: sha('3') }))
    agg.add(located({ id: 'assigned_value', kind: 'reference', file: 'ci.yml', line: 3, commit: sha('4') }))
    agg.add(located({ id: 'digits10', kind: 'number', allowed: false, file: 'doc.md', line: 5, commit: sha('5') }))
    agg.add(located({ id: 'digits10', kind: 'number', allowed: true, file: 'doc.md', line: 6, commit: sha('5') }))
    agg.add(located({ id: 'digits13', kind: 'number', allowed: false, source: 'github', file: 'PR#9:body', line: 2, commit: undefined }))
    expect(agg.totals()).toEqual({
      secret: 2,
      info: 0,
      reference: 1,
      numberAllowed: 1,
      numberOther: 2,
    })
    const text = formatReport(agg, COVERAGE)
    expect(text).toContain('x/y.ts:7@2222222')
    expect(text).toContain('x/y.ts:9@3333333')
    expect(text).toContain('PR#9:body:2')
    expect(text).toContain('doc.md')
    expect(text).not.toContain(sha('2'))
  })

  it('states what was not scanned, and never says clean when something was left out', () => {
    const text = formatReport(new Aggregator(), COVERAGE)
    expect(text).toContain('NOT SCANNED')
    expect(text).toContain('Actions logs')
    expect(text).toContain('Discussions')
    expect(text).not.toMatch(/\bclean\b/i)
  })

  it('says STOP when a secret-like value was found, and not otherwise', () => {
    const none = formatReport(new Aggregator(), COVERAGE)
    expect(none).not.toContain('STOP')
    const agg = new Aggregator()
    agg.add(located({ id: 'jwt', kind: 'secret' }))
    expect(formatReport(agg, COVERAGE)).toContain('STOP')
  })
})

describe('runner on a throw-away repository', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
    })

  function makeRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'secret-scan-'))
    git(dir, 'init', '-q', '-b', 'main')
    return dir
  }
  function commit(dir: string, files: Record<string, string>, message: string) {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), body)
      git(dir, 'add', '--', name)
    }
    git(dir, 'commit', '-q', '-m', message)
  }
  function scan(dir: string) {
    return spawnSync(process.execPath, [join(root, 'scripts', 'secret-scan.mjs'), '--no-gh', '--repo-dir', dir], {
      encoding: 'utf8',
      cwd: root,
    })
  }

  it('finds a secret in an old commit after it was deleted, with a position, without the value', () => {
    const dir = makeRepo()
    try {
      commit(dir, { 'notes.txt': 'hello\n' }, 'first')
      commit(dir, { 'config/app.txt': `a\nb\nkey = ${SECRET_KEY}\n`, 'ids.md': `phone ${TEN}\nfake ${ALLOWED_NUMBERS[1]}\n` }, 'add config')
      const addCommit = git(dir, 'rev-parse', 'HEAD').trim()
      git(dir, 'rm', '-q', 'config/app.txt')
      git(dir, 'commit', '-q', '-m', 'remove it again')

      const run = scan(dir)
      const output = run.stdout + run.stderr
      expect(run.status).toBe(2)
      expect(output).toContain(`config/app.txt:3@${addCommit.slice(0, 7)}`)
      expect(output).toContain('STOP')
      expect(output).toMatch(/ids\.md/)
      for (const value of [SECRET_KEY, TEN, ALLOWED_NUMBERS[1]]) expect(output).not.toContain(value)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('exits 0 with only references and fake numbers, and still lists what was not scanned', () => {
    const dir = makeRepo()
    try {
      commit(dir, { '.github/ci.yml': 'run: echo "DEV_USER_PASSWORD=$password"\n', 'a.md': `${ALLOWED_NUMBERS[0]}\n` }, 'ci')
      const run = scan(dir)
      const output = run.stdout + run.stderr
      expect(run.status).toBe(0)
      expect(output).not.toContain('STOP')
      expect(output).toContain('NOT SCANNED')
      expect(output).toContain('GitHub')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('checks every commit tree for assigned values and says how many were reference-only', () => {
    const dir = makeRepo()
    try {
      commit(dir, { 'ci.yml': 'a: DEV_USER_PASSWORD=$one\n' }, 'one')
      commit(dir, { 'ci.yml': 'a: DEV_USER_PASSWORD=$one\nb: SUPABASE_DB_URL=${two}\n' }, 'two')
      commit(dir, { 'other.txt': 'x\n' }, 'three')
      const run = scan(dir)
      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/assignment check.*commits with assignment names: 3.*not reference-form: 0/s)
      // per file: ci.yml is in all three commits (1 + 2 + 2 lines), every one in reference form
      expect(run.stdout).toMatch(/ci\.yml\s+commits=3 lines=5 reference-form=5 empty-value=0 not-reference-form=0/)
      expect(run.stdout).not.toMatch(/other\.txt\s+commits/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

// ===========================================================================
// B1b: reviewed allowlist, numbers with separators, unreachable objects,
// the list of manual checks.
// ===========================================================================

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

describe('formatted numbers (dashes, spaces, +66)', () => {
  const join = (parts: string[], glue: string) => parts.join(glue)

  it('finds a mobile with separators, a dashed 13-digit id and a +66 number', () => {
    expect(ids(`tel ${join(['077', '777', '7777'], '-')}`)).toEqual(['number:phone_separated:other'])
    expect(ids(`id ${join(['8', '8888', '88888', '88', '8'], ' ')}`)).toEqual(['number:national_id_separated:other'])
    expect(ids(`tel ${join(['+66', '77', '777', '7777'], ' ')}`)).toEqual(['number:plus66_number:other'])
  })

  it('the fake numbers written with separators are on the allowlist', () => {
    expect(ids(join(['000', '000', '0000'], '-'))).toEqual(['number:phone_separated:allowed'])
    expect(ids(join(['1', '2345', '67890', '12', '3'], '-'))).toEqual(['number:national_id_separated:allowed'])
    expect(ids(join(['+66', '00', '000', '0000'], ' '))).toEqual(['number:plus66_number:allowed'])
  })

  it('dates and plain words are not numbers', () => {
    expect(ids('released 2026-12-18 in v0.12.3')).toEqual([])
  })

  it('does not print the number', () => {
    const phone = join(['077', '777', '7777'], '-')
    expect(JSON.stringify(scanLine(`tel ${phone}`))).not.toContain(phone)
  })
})

describe('parseAllowlist', () => {
  const entry = (over: Record<string, unknown> = {}) => ({
    id: 'assigned_value',
    commit: sha('a'),
    file: '.env.example',
    line: 13,
    reason: 'prose in a comment line, reviewed by the owner',
    reviewed: '2026-12-18',
    ...over,
  })

  it('accepts an exact, reviewed entry (optionally bound to the line content)', () => {
    const list = parseAllowlist({ entries: [entry(), entry({ line: 15, lineSha256: sha256('x') })] })
    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({ id: 'assigned_value', commit: sha('a'), file: '.env.example', line: 13 })
    expect(parseAllowlist({ entries: [] })).toEqual([])
  })

  it.each([
    ['a key pattern (never allowlistable)', { id: 'supabase_secret_key' }],
    ['a jwt (never allowlistable)', { id: 'jwt' }],
    ['a short commit id', { commit: 'abc1234' }],
    ['a wildcard in the file', { file: 'src/*.ts' }],
    ['a question mark in the file', { file: 'a?.md' }],
    ['an absolute file', { file: '/etc/x' }],
    ['line 0', { line: 0 }],
    ['a fractional line', { line: 1.5 }],
    ['no reason', { reason: '' }],
    ['a reason with a secret-like value', { reason: 'see ' + SECRET_KEY }],
    ['a reason with a number', { reason: 'phone ' + TEN }],
    ['a bad date', { reviewed: '18 Dec 2026' }],
    ['an impossible date', { reviewed: '2026-13-45' }],
    ['a bad line hash', { lineSha256: 'abc' }],
    ['an unknown field', { value: 'x' }],
  ])('rejects %s', (_label, over) => {
    expect(() => parseAllowlist({ entries: [entry(over)] })).toThrow(/allowlist entry #1/)
  })

  it('rejects duplicates and a wrong shape, and its messages hold no value', () => {
    expect(() => parseAllowlist({ entries: [entry(), entry()] })).toThrow(/duplicate/)
    expect(() => parseAllowlist([])).toThrow(/allowlist/)
    expect(() => parseAllowlist(null)).toThrow(/allowlist/)
    try {
      parseAllowlist({ entries: [entry({ reason: 'see ' + SECRET_KEY })] })
    } catch (error) {
      expect(String(error)).not.toContain(SECRET_KEY)
    }
  })
})

describe('PatchScanner: line hash', () => {
  it('gives the hash of the line without its prefix and without a trailing CR, never the line', () => {
    const found: Located[] = []
    const scanner = new PatchScanner((f) => found.push(f))
    const text = `key ${SECRET_KEY}`
    for (const line of [
      `${SOH}${sha('a')}${STX}msg ${SECRET_KEY}`,
      ETX,
      '',
      'diff --git a/f.txt b/f.txt',
      '--- /dev/null',
      '+++ b/f.txt',
      '@@ -0,0 +1,1 @@',
      `+${text}\r`,
    ]) {
      scanner.feed(line)
    }
    expect(found.map((f) => [f.source, f.lineSha256])).toEqual([
      ['message', sha256(`msg ${SECRET_KEY}`)],
      ['diff', sha256(text)],
    ])
  })
})

describe('Aggregator with an allowlist', () => {
  const makeList = () => parseAllowlist({
    entries: [
      { id: 'digits10', commit: sha('b'), file: 'x.txt', line: 4, reason: 'owner reviewed: sample number', reviewed: '2026-12-18' },
      { id: 'assigned_value', commit: sha('c'), file: 'y.txt', line: 2, lineSha256: sha256('same line'), reason: 'owner reviewed: prose', reviewed: '2026-12-18' },
      { id: 'digits13', commit: sha('d'), file: 'never.txt', line: 9, reason: 'owner reviewed: matches nothing', reviewed: '2026-12-18' },
    ],
  })

  it('counts an exact match apart, and every near miss still counts', () => {
    const agg = new Aggregator(makeList())
    const n = (over: Partial<Located>) => located({ id: 'digits10', kind: 'number', allowed: false, file: 'x.txt', line: 4, commit: sha('b'), ...over })
    agg.add(n({})) // exact: allowlisted
    agg.add(n({ line: 5 }))
    agg.add(n({ commit: sha('e') }))
    agg.add(n({ file: 'z.txt' }))
    agg.add(n({ id: 'digits13' }))
    expect(agg.allowlistedCount()).toBe(1)
    expect(agg.totals().numberOther).toBe(4)
  })

  it('an entry bound to the line content matches only that content', () => {
    const agg = new Aggregator(makeList())
    const s = (hash: string) => located({ id: 'assigned_value', kind: 'secret', file: 'y.txt', line: 2, commit: sha('c'), lineSha256: hash })
    agg.add(s(sha256('same line')))
    agg.add(s(sha256('another line')))
    agg.add({ ...s(sha256('same line')), lineSha256: undefined })
    expect(agg.allowlistedCount()).toBe(1)
    expect(agg.totals().secret).toBe(2)
  })

  it('names the entries that matched nothing', () => {
    const agg = new Aggregator(makeList())
    agg.add(located({ id: 'digits10', kind: 'number', allowed: false, file: 'x.txt', line: 4, commit: sha('b') }))
    expect(agg.staleEntries().map((e) => e.file)).toEqual(['y.txt', 'never.txt'])
  })

  it('the report lists allowlisted findings apart, warns about stale entries, and says STOP only for what is left', () => {
    const agg = new Aggregator(makeList())
    agg.add(located({ id: 'digits10', kind: 'number', allowed: false, file: 'x.txt', line: 4, commit: sha('b') }))
    const text = formatReport(agg, COVERAGE)
    expect(text).toContain('allowlisted by the owner')
    expect(text).toContain('x.txt:4@bbbbbbb')
    expect(text).toContain('owner reviewed: sample number')
    expect(text).toContain('2026-12-18')
    expect(text).toMatch(/STALE.*never\.txt:9@ddddddd/)
    expect(text).toMatch(/STALE.*y\.txt:2@ccccccc/)
    expect(text).not.toContain('STOP')
    expect(text).toContain('numbers-not-on-allowlist=0')
  })
})

describe('report: positions, manual checks, unreachable objects', () => {
  it('prints every position of a number, not only the first', () => {
    const agg = new Aggregator()
    for (const line of [3, 8, 13]) {
      agg.add(located({ id: 'digits10', kind: 'number', allowed: false, file: 'many.md', line, commit: sha('7') }))
    }
    const text = formatReport(agg, COVERAGE)
    for (const line of [3, 8, 13]) expect(text).toContain(`many.md:${line}@7777777`)
  })

  it('lists what only the owner can check, and what to look at', () => {
    const text = formatReport(new Aggregator(), COVERAGE)
    expect(text).toContain('MANUAL CHECK')
    for (const word of ['Actions', 'wiki', 'Discussions', 'gists', 'edit history']) expect(text).toContain(word)
  })

  it('unreachable objects read as text are not listed as not scanned; the unread rest is', () => {
    const read = formatReport(new Aggregator(), { ...COVERAGE, unreachableObjects: 5, unreachableUnread: 2 })
    expect(read).toContain('2 unreachable git objects not read as text')
    expect(read).not.toContain('5 unreachable git objects (no ref')
    const old = formatReport(new Aggregator(), { ...COVERAGE, unreachableObjects: 5 })
    expect(old).toContain('5 unreachable git objects')
  })
})

describe('runner: allowlist, separators, unreachable objects', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const NAME = 'SUPABASE_' + 'DB_URL'
  const PLAIN = 'plain' + 'value'
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  function makeRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'secret-scan-b1b-'))
    git(dir, 'init', '-q', '-b', 'main')
    return dir
  }
  function commit(dir: string, files: Record<string, string>, message: string) {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), body)
      git(dir, 'add', '--', name)
    }
    git(dir, 'commit', '-q', '-m', message)
    return git(dir, 'rev-parse', 'HEAD').trim()
  }
  function scan(dir: string, ...extra: string[]) {
    return spawnSync(process.execPath, [join(root, 'scripts', 'secret-scan.mjs'), '--no-gh', '--repo-dir', dir, ...extra], {
      encoding: 'utf8',
      cwd: root,
    })
  }
  const withRepo = (body: (dir: string) => void) => {
    const dir = makeRepo()
    try {
      body(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const allowFile = (dir: string, entries: unknown[]) => {
    const file = join(dir, '..', `allow-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
    writeFileSync(file, JSON.stringify({ entries }))
    return file
  }

  it('without an allowlist the line is a finding; with the exact entry it is counted apart and the exit is 0', () => {
    withRepo((dir) => {
      const lineText = `${NAME}: ${PLAIN}`
      const id = commit(dir, { 'cfg.txt': `first\n${lineText}\n` }, 'add config')

      const bare = scan(dir)
      expect(bare.status).toBe(2)
      expect(bare.stdout).toContain(`cfg.txt:2@${id.slice(0, 7)}`)
      expect(bare.stdout).toMatch(/not reference-form: 1/)

      const entry = { id: 'assigned_value', commit: id, file: 'cfg.txt', line: 2, lineSha256: sha256(lineText), reason: 'owner reviewed: example text, not a value', reviewed: '2026-12-18' }
      const allow = allowFile(dir, [entry])
      try {
        const run = scan(dir, '--allowlist', allow)
        const output = run.stdout + run.stderr
        expect(run.status).toBe(0)
        expect(output).toContain('allowlisted by the owner')
        expect(output).toContain('owner reviewed: example text, not a value')
        expect(output).not.toContain('STOP')
        expect(output).not.toContain('STALE')
        expect(output).toMatch(/not reference-form: 0/)
        expect(output).not.toContain(PLAIN)
      } finally {
        rmSync(allow, { force: true })
      }
    })
  }, 30_000)

  it('an entry that points at another line matches nothing: STALE, and the finding stays', () => {
    withRepo((dir) => {
      const id = commit(dir, { 'cfg.txt': `first\n${NAME}: ${PLAIN}\n` }, 'add config')
      const allow = allowFile(dir, [{ id: 'assigned_value', commit: id, file: 'cfg.txt', line: 1, reason: 'owner reviewed: wrong line on purpose', reviewed: '2026-12-18' }])
      try {
        const run = scan(dir, '--allowlist', allow)
        expect(run.status).toBe(2)
        expect(run.stdout).toMatch(/STALE.*cfg\.txt:1@/)
      } finally {
        rmSync(allow, { force: true })
      }
    })
  }, 30_000)

  it('an invalid allowlist stops the run with exit 1 and a message that holds no value', () => {
    withRepo((dir) => {
      commit(dir, { 'a.txt': 'x\n' }, 'one')
      const allow = allowFile(dir, [{ id: 'assigned_value', commit: sha('a'), file: 'src/*.ts', line: 1, reason: 'owner reviewed: too wide', reviewed: '2026-12-18' }])
      try {
        const run = scan(dir, '--allowlist', allow)
        expect(run.status).toBe(1)
        expect(run.stderr).toMatch(/allowlist entry #1/)
        expect(run.stdout).toBe('')
      } finally {
        rmSync(allow, { force: true })
      }
    })
  }, 30_000)

  it('reads objects no ref points to, and reports where, without the value', () => {
    withRepo((dir) => {
      commit(dir, { 'notes.txt': 'hello\n' }, 'first')
      commit(dir, { 'secret.txt': `key = ${SECRET_KEY}\n` }, 'oops')
      git(dir, 'reset', '-q', '--hard', 'HEAD~1')
      git(dir, 'reflog', 'expire', '--expire=now', '--all')
      const run = scan(dir)
      const output = run.stdout + run.stderr
      expect(run.status).toBe(2)
      expect(output).toMatch(/\(unreachable blob [0-9a-f]{7}\):1/)
      expect(output).not.toContain(SECRET_KEY)
    })
  }, 30_000)

  it('counts numbers written with separators, by position, and lists the manual checks', () => {
    withRepo((dir) => {
      const phone = ['077', '777', '7777'].join('-')
      const id = commit(dir, { 'doc.md': `call ${phone}\n` }, 'doc')
      const run = scan(dir)
      expect(run.status).toBe(0)
      expect(run.stdout).toContain(`doc.md:1@${id.slice(0, 7)}`)
      expect(run.stdout).toContain('phone_separated')
      expect(run.stdout).toContain('MANUAL CHECK')
      expect(run.stdout).not.toContain(phone)
    })
  }, 30_000)
})
