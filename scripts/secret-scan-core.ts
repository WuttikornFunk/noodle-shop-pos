// T9.2 PR B1: the pure part of the secret scanner (run by secret-scan.mjs,
// `npm run secrets:scan`; tests in tests/unit/secret-scan.test.ts).
//
// The rule that shapes every type below: a finding says WHAT was found (a
// pattern id), WHERE (file, line, commit) and nothing else. The matched text is
// dropped inside scanLine() and is never stored, so it cannot be printed by
// any later step, in a terminal, a log, a commit message or a PR.
//
// Not a proof: a scan that finds nothing does not show that nothing leaked
// (see NOT_SCANNED_ALWAYS, MANUAL_CHECKS and the coverage the report prints).

import { createHash } from 'node:crypto'

export const ALLOWED_NUMBERS = ['0000000000', '1234567890123', '0123456789012'] as const

export type Kind = 'secret' | 'info' | 'reference' | 'number'

/** One thing found on a line. No text of the match is kept. */
export type Finding = {
  id: string
  kind: Kind
  /** numbers only: true when it is one of ALLOWED_NUMBERS */
  allowed?: boolean
  /** position in the line (0-based), for ordering only */
  column?: number
}

export type Located = Finding & {
  source: 'diff' | 'message' | 'github' | 'unreachable'
  /** a path, or for GitHub text a place such as "#12:body" */
  file?: string
  line?: number
  commit?: string
  /** sha256 of the line the finding is on (no trailing CR). Used only to bind an allowlist
   *  entry to the content of a line; never printed. */
  lineSha256?: string
}

export type TextFinding = Finding & { line: number }

const ALLOWED = new Set<string>(ALLOWED_NUMBERS)

/** Names whose assigned value is a secret. Also the pattern for the tree check. */
export const ASSIGNMENT_NAMES = [
  'SUPABASE_SECRET_KEY',
  'SUPABASE_DB_URL',
  'DEV_USER_PASSWORD',
  'QR_MANAGER_PASSWORD',
  'SUPABASE_ACCESS_TOKEN',
] as const
export const ASSIGNMENT_GREP = ASSIGNMENT_NAMES.join('|')

const SECRET_PATTERNS: { id: string; kind: Kind; re: RegExp }[] = [
  { id: 'supabase_secret_key', kind: 'secret', re: /sb_secret_[A-Za-z0-9_-]{10,}/g },
  { id: 'supabase_publishable_key', kind: 'info', re: /sb_publishable_[A-Za-z0-9_-]{10,}/g },
  { id: 'jwt', kind: 'secret', re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}/g },
  { id: 'connection_string_password', kind: 'secret', re: /postgres(?:ql)?:\/\/[^:@/\s]+:[^@/\s]+@/g },
  { id: 'private_key_block', kind: 'secret', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { id: 'supabase_access_token', kind: 'secret', re: /sbp_[A-Za-z0-9]{20,}/g },
  { id: 'github_token', kind: 'secret', re: /gh[pousr]_[A-Za-z0-9]{30,}/g },
]

const ASSIGNMENT = new RegExp(`\\b(?:${ASSIGNMENT_GREP})\\b["']?\\s*[:=]\\s*(\\S+)`, 'g')
const REFERENCE_VALUE = /^(?:\$|<|\{\{|%|process\.env|import\.meta|\.\.\.|x{3,}|your[-_ ]|changeme|placeholder)/i

// Same boundaries as tests/unit/fake-numbers.test.ts: not part of a longer run
// of digits or letters.
const TEN_DIGITS = /(?<![0-9A-Za-z])0[0-9]{9}(?![0-9A-Za-z])/g
const THIRTEEN_DIGITS = /(?<![0-9A-Za-z])[0-9]{13}(?![0-9A-Za-z])/g

// The same numbers written with separators (as tests/unit/fake-numbers.test.ts looks for them).
// The +66 form goes first: the digits inside it must not be counted a second time.
const PLUS66 = /\+66[- ]?[0-9]{1,2}[- ]?[0-9]{3}[- ]?[0-9]{4}/g
const PHONE_SEPARATED = /(?<![0-9A-Za-z])0[0-9]{1,2}[- .][0-9]{3}[- .]?[0-9]{4}(?![0-9A-Za-z])/g
const NATIONAL_ID_SEPARATED = /(?<![0-9A-Za-z])[0-9][- ][0-9]{4}[- ][0-9]{5}[- ][0-9]{2}[- ][0-9](?![0-9A-Za-z])/g
const digitsOf = (text: string) => text.replace(/[^0-9]/g, '')

/** Findings on one line, in the order they appear. */
export function scanLine(line: string): Finding[] {
  const found: Finding[] = []

  for (const { id, kind, re } of SECRET_PATTERNS) {
    for (const m of line.matchAll(re)) found.push({ id, kind, column: m.index })
  }

  for (const m of line.matchAll(ASSIGNMENT)) {
    const value = (m[1] ?? '').replace(/^["'`]+/, '')
    if (value === '' || value.startsWith('#')) continue // empty, or only a comment follows
    found.push({ id: 'assigned_value', kind: REFERENCE_VALUE.test(value) ? 'reference' : 'secret', column: m.index })
  }

  for (const [re, id] of [
    [TEN_DIGITS, 'digits10'],
    [THIRTEEN_DIGITS, 'digits13'],
  ] as const) {
    for (const m of line.matchAll(re)) {
      found.push({ id, kind: 'number', allowed: ALLOWED.has(m[0]), column: m.index })
    }
  }

  const taken: [number, number][] = []
  const free = (start: number, end: number) => taken.every(([a, b]) => end <= a || start >= b)
  for (const [re, id, normalise] of [
    [PLUS66, 'plus66_number', (m: string) => '0' + digitsOf(m).slice(2)],
    [PHONE_SEPARATED, 'phone_separated', digitsOf],
    [NATIONAL_ID_SEPARATED, 'national_id_separated', digitsOf],
  ] as const) {
    for (const m of line.matchAll(re)) {
      const start = m.index ?? 0
      if (!free(start, start + m[0].length)) continue
      taken.push([start, start + m[0].length])
      found.push({ id, kind: 'number', allowed: ALLOWED.has(normalise(m[0])), column: start })
    }
  }

  return found.sort((a, b) => (a.column ?? 0) - (b.column ?? 0))
}

/** Findings in a text of several lines (PR and issue text), with the line inside it. */
export function scanText(text: string): TextFinding[] {
  const out: TextFinding[] = []
  text.split(/\r?\n/).forEach((line, index) => {
    for (const f of scanLine(line)) out.push({ ...f, line: index + 1 })
  })
  return out
}

/** File names that must never be tracked. .env.example is fine. */
const RISKY_FILE_NAME = /(^|\/)\.env(\.(?!example$)[^/]*)?$|\.pem$|\.key$|(^|\/)qr-tables[^/]*$|(^|\/)snippets\//

// --- git log -p parser ------------------------------------------------------

const SOH = '\x01' // starts a commit: SOH hash STX message ETX, then its diff
const STX = '\x02'
const ETX = '\x03'

/** The `git log` format the parser reads. */
export const GIT_LOG_FORMAT = '--format=%x01%H%x02%B%x03'

type State = 'idle' | 'message' | 'header' | 'hunk'

export class PatchScanner {
  stats = { commits: 0, binaryDiffs: 0 }
  private state: State = 'idle'
  private commit = ''
  private file: string | undefined
  private messageLine = 0
  private newLine = 0
  private prefix = 1
  private onFinding: (found: Located) => void

  constructor(onFinding: (found: Located) => void) {
    this.onFinding = onFinding
  }

  feed(line: string): void {
    if (line.startsWith(SOH)) {
      this.commit = line.slice(1, 41)
      this.stats.commits += 1
      this.state = 'message'
      this.file = undefined
      this.messageLine = 0
      this.messageChunk(line.slice(line.indexOf(STX) + 1))
      return
    }
    if (this.state === 'idle') return
    if (this.state === 'message') {
      this.messageChunk(line)
      return
    }

    if (line.startsWith('diff ')) {
      this.state = 'header'
      this.file = pathFromDiffHeader(line)
      if (this.file !== undefined && RISKY_FILE_NAME.test(this.file)) {
        this.onFinding({ id: 'risky_file_name', kind: 'secret', source: 'diff', file: this.file, commit: this.commit })
      }
      return
    }

    if (this.state === 'header') {
      if (line.startsWith('+++ b/')) this.file = line.slice(6)
      else if (line.startsWith('Binary files ')) this.stats.binaryDiffs += 1
      else if (line.startsWith('@@')) this.startHunk(line)
      return
    }

    // inside a hunk: every line starts with one prefix column per parent
    if (line.startsWith('@@')) {
      this.startHunk(line)
      return
    }
    if (line.startsWith('\\')) return // "\ No newline at end of file"
    const marks = line.slice(0, this.prefix)
    if (marks.includes('-')) return // not in the new version of the file
    if (marks.length > 0 && /^\+*$/.test(marks)) {
      const text = line.slice(this.prefix)
      for (const f of scanLine(text)) {
        this.onFinding({ ...f, source: 'diff', file: this.file, line: this.newLine, commit: this.commit, lineSha256: lineHash(text) })
      }
    }
    this.newLine += 1
  }

  finish(): void {
    this.state = 'idle'
  }

  private startHunk(line: string): void {
    const header = /^(@{2,}) (.*?) \1/.exec(line)
    const plus = header?.[2]?.split(' ').find((token) => token.startsWith('+'))
    this.prefix = (header?.[1]?.length ?? 2) - 1
    this.newLine = plus === undefined ? 1 : Number.parseInt(plus.slice(1), 10)
    this.state = 'hunk'
  }

  private messageChunk(text: string): void {
    const end = text.indexOf(ETX)
    const part = end === -1 ? text : text.slice(0, end)
    this.messageLine += 1
    for (const f of scanLine(part)) {
      this.onFinding({ ...f, source: 'message', line: this.messageLine, commit: this.commit, lineSha256: lineHash(part) })
    }
    if (end !== -1) this.state = 'header'
  }
}

/** sha256 of a line without its trailing CR: binds an allowlist entry to what the line says. */
export function lineHash(text: string): string {
  return createHash('sha256').update(text.replace(/\r$/, '')).digest('hex')
}

function pathFromDiffHeader(line: string): string | undefined {
  const git = /^diff --git a\/.+ b\/(.+)$/.exec(line)
  if (git) return git[1]
  const combined = /^diff --(?:cc|combined) (.+)$/.exec(line)
  return combined?.[1]
}

// --- the allowlist of reviewed findings ----------------------------------------------

/** Only these can be allowlisted. A key, a token or a private key never can. */
export const ALLOWLISTABLE_IDS = [
  'assigned_value',
  'digits10',
  'digits13',
  'phone_separated',
  'national_id_separated',
  'plus66_number',
] as const

/**
 * One finding the owner has looked at and confirmed is not a secret. It names ONE
 * place: a commit (all 40 characters), a file, a line, and the pattern. No wildcard.
 * With lineSha256 it also holds only while the line says what it said when it was
 * reviewed. "file" for a commit message is "(commit message)".
 */
export type AllowEntry = {
  id: string
  commit: string
  file: string
  line: number
  lineSha256?: string
  reason: string
  reviewed: string
}

const ENTRY_KEYS = new Set(['id', 'commit', 'file', 'line', 'lineSha256', 'reason', 'reviewed'])

function isRealDate(text: string): boolean {
  const d = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text
}

function entryProblem(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'is not an object'
  const e = raw as Record<string, unknown>
  for (const key of Object.keys(e)) if (!ENTRY_KEYS.has(key)) return `has an unknown field (${key.slice(0, 30)})`
  if (typeof e.id !== 'string' || !(ALLOWLISTABLE_IDS as readonly string[]).includes(e.id)) {
    return `id must be one of: ${ALLOWLISTABLE_IDS.join(', ')} (keys and tokens can never be allowlisted)`
  }
  if (typeof e.commit !== 'string' || !/^[0-9a-f]{40}$/.test(e.commit)) return 'commit must be all 40 hex characters'
  if (typeof e.file !== 'string' || e.file === '' || e.file.startsWith('/') || /[*?[\]{}]/.test(e.file)) {
    return 'file must be one exact relative path (no wildcard)'
  }
  if (!Number.isInteger(e.line) || (e.line as number) < 1) return 'line must be a whole number from 1'
  if (e.lineSha256 !== undefined && (typeof e.lineSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.lineSha256))) {
    return 'lineSha256 must be 64 hex characters'
  }
  if (typeof e.reason !== 'string' || e.reason.trim().length < 10) return 'reason is required (at least 10 characters)'
  if (typeof e.reviewed !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.reviewed) || !isRealDate(e.reviewed)) {
    return 'reviewed must be a real date, YYYY-MM-DD'
  }
  if (scanLine(e.reason).length > 0 || scanLine(e.file).length > 0) return 'reason or file holds something secret-like or a number'
  return undefined
}

/** Checks the allowlist file's content. Messages name the entry number, never a value. */
export function parseAllowlist(raw: unknown): AllowEntry[] {
  const entries = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as { entries?: unknown }).entries : undefined
  if (!Array.isArray(entries)) throw new Error('allowlist: expected an object with an "entries" list')
  const seen = new Set<string>()
  return entries.map((item: unknown, index: number) => {
    const problem = entryProblem(item)
    if (problem !== undefined) throw new Error(`allowlist entry #${index + 1}: ${problem}`)
    const e = item as AllowEntry
    const key = [e.id, e.commit, e.file, e.line, e.lineSha256 ?? ''].join('|')
    if (seen.has(key)) throw new Error(`allowlist entry #${index + 1}: duplicate of an earlier entry`)
    seen.add(key)
    return e
  })
}

// --- aggregation and report -----------------------------------------------------

export type Totals = { secret: number; info: number; reference: number; numberAllowed: number; numberOther: number }

type Row = {
  kind: Kind
  id: string
  source: Located['source']
  file: string
  count: number
  commits: Set<string>
  examples: string[]
}

const MAX_EXAMPLES = 20
/** numbers are few and the owner checks each one, so every position is printed */
const MAX_NUMBER_POSITIONS = 1000

function place(f: Located): string {
  const where = f.file ?? (f.source === 'message' ? '(commit message)' : '(unknown)')
  const at = f.line === undefined ? where : `${where}:${f.line}`
  return f.commit === undefined ? at : `${at}@${f.commit.slice(0, 7)}`
}

export class Aggregator {
  private rows = new Map<string, Row>()
  private sums: Totals = { secret: 0, info: 0, reference: 0, numberAllowed: 0, numberOther: 0 }
  private entries: AllowEntry[]
  private used = new Map<AllowEntry, number>()

  constructor(entries: AllowEntry[] = []) {
    this.entries = entries
  }

  /** Findings set aside because an allowlist entry names exactly their place. */
  allowlistedCount(): number {
    let n = 0
    for (const count of this.used.values()) n += count
    return n
  }

  /** The entry that names exactly this finding's place, if any. */
  matching(f: Located, file: string): AllowEntry | undefined {
    return this.entries.find(
      (e) =>
        e.id === f.id &&
        e.commit === f.commit &&
        e.file === file &&
        e.line === f.line &&
        (e.lineSha256 === undefined || e.lineSha256 === f.lineSha256),
    )
  }

  /** For checks outside add() (the tree check): this entry was used `count` times. */
  markUsed(entry: AllowEntry, count = 1): void {
    this.used.set(entry, (this.used.get(entry) ?? 0) + count)
  }

  get allowEntries(): readonly AllowEntry[] {
    return this.entries
  }

  usedEntries(): { entry: AllowEntry; count: number }[] {
    return this.entries.filter((e) => this.used.has(e)).map((entry) => ({ entry, count: this.used.get(entry) ?? 0 }))
  }

  staleEntries(): AllowEntry[] {
    return this.entries.filter((e) => !this.used.has(e))
  }

  add(f: Located): void {
    const where = f.file ?? (f.source === 'message' ? '(commit message)' : '(unknown)')
    const entry = f.kind === 'reference' || f.allowed === true ? undefined : this.matching(f, where)
    if (entry !== undefined) {
      this.markUsed(entry)
      return
    }
    if (f.kind === 'number') {
      if (f.allowed === true) {
        this.sums.numberAllowed += 1
        return // counted, not listed
      }
      this.sums.numberOther += 1
    } else {
      this.sums[f.kind] += 1
    }
    const file = f.file ?? (f.source === 'message' ? '(commit message)' : '(unknown)')
    const key = [f.kind, f.id, f.source, file].join('\u0000')
    let row = this.rows.get(key)
    if (row === undefined) {
      row = { kind: f.kind, id: f.id, source: f.source, file, count: 0, commits: new Set(), examples: [] }
      this.rows.set(key, row)
    }
    row.count += 1
    if (f.commit !== undefined) row.commits.add(f.commit)
    if (row.examples.length < (f.kind === 'number' ? MAX_NUMBER_POSITIONS : MAX_EXAMPLES)) row.examples.push(place(f))
  }

  totals(): Totals {
    return { ...this.sums }
  }

  list(kind: Kind): Row[] {
    return [...this.rows.values()]
      .filter((r) => r.kind === kind)
      .sort((a, b) => a.id.localeCompare(b.id) || a.file.localeCompare(b.file))
  }
}

export type AssignmentCheck = {
  commitsChecked: number
  commitsWithNames: number
  lines: number
  referenceForm: number
  emptyValue: number
  notReferenceForm: number
  /** lines set aside because an allowlist entry holds their content hash */
  allowlisted?: number
  /** file:line@commit of the lines that are not in reference form */
  examples: string[]
  /** the same counts per file, over every commit tree */
  files: {
    file: string
    commits: number
    lines: number
    referenceForm: number
    emptyValue: number
    notReferenceForm: number
    allowlisted?: number
  }[]
}

export type Coverage = {
  commits: number
  refs: number
  shallow: boolean
  mergeCommits: number
  binaryDiffs: number
  unreachableObjects: number
  /** of those, how many were not read as text (trees, binary files). Absent: none were read. */
  unreachableUnread?: number
  github: { name: string; scanned: number; error?: string }[]
  notScanned: string[]
  assignmentCheck?: AssignmentCheck
}

/** What this scanner does not cover, and no other tool here does either. Printed every time. */
export const NOT_SCANNED_ALWAYS = [
  'files outside git (the working folder, .env, out/); objects that exist only in another clone or on GitHub',
  'secrets that match no pattern here, such as an ordinary password with no variable name before it',
  'numbers written some other way: other separators, or inside a longer string such as an EMV QR payload (only unbroken 10/13-digit runs, and dashed/spaced/+66 forms, are counted)',
  'images and other binary files are not read',
  'the MANUAL CHECK list below',
  'recipient numbers inside EMV QR payloads (tag 29) are not decoded',
]

/** What only the owner can look at: nothing on this machine reaches it, and no roundabout way is used. */
export const MANUAL_CHECKS = [
  'GitHub Actions run logs (repository > Actions > each run, search the log for key names and numbers)',
  'the repository wiki, if it is enabled (repository > Wiki)',
  'GitHub Discussions, if enabled (repository > Discussions)',
  'gists of the owner account (gist.github.com, look for pasted env files or notes)',
  'edit history and deleted comments of PRs and issues (the "edited" menu on a comment shows earlier versions)',
]

export function formatReport(agg: Aggregator, coverage: Coverage): string {
  const totals = agg.totals()
  const out: string[] = []
  const rowLine = (r: Row) =>
    `  ${r.id}  ${r.file}  occurrences=${r.count}${r.commits.size > 0 ? ` commits=${r.commits.size}` : ''}\n    at: ${r.examples.join(' ')}`

  out.push('secret-scan report (counts and positions only; no matched text is ever printed)')
  out.push(
    `totals: secret-like=${totals.secret} info=${totals.info} reference-form=${totals.reference} ` +
      `numbers-on-allowlist=${totals.numberAllowed} numbers-not-on-allowlist=${totals.numberOther}`,
  )

  out.push('', `== possible secrets (${totals.secret}) ==`)
  const secrets = agg.list('secret')
  out.push(...(secrets.length === 0 ? ['  none found by these patterns'] : secrets.map(rowLine)))

  const infos = agg.list('info')
  if (infos.length > 0) out.push('', `== for information (${totals.info}; e.g. a publishable key is public by design but should not sit in files) ==`, ...infos.map(rowLine))

  const refs = agg.list('reference')
  out.push('', `== assigned values in reference form (${totals.reference}; a variable or placeholder, not a value) ==`)
  out.push(...(refs.length === 0 ? ['  none'] : refs.map(rowLine)))

  const check = coverage.assignmentCheck
  if (check !== undefined) {
    out.push(
      '',
      '== assignment check (every commit tree, read in memory) ==',
      `  commits checked: ${check.commitsChecked}; commits with assignment names: ${check.commitsWithNames}; ` +
        `lines: ${check.lines}; reference-form: ${check.referenceForm}; empty value: ${check.emptyValue}; ` +
        `not reference-form: ${check.notReferenceForm}`,
    )
    for (const f of [...check.files].sort((a, b) => a.file.localeCompare(b.file))) {
      out.push(
        `  ${f.file}  commits=${f.commits} lines=${f.lines} reference-form=${f.referenceForm} ` +
          `empty-value=${f.emptyValue} not-reference-form=${f.notReferenceForm}`,
      )
    }
    if (check.allowlisted !== undefined) out.push(`  allowlisted by the owner (line content hash matches an entry): ${check.allowlisted}`)
    if (check.examples.length > 0) out.push(`  first not-reference-form positions: ${check.examples.join(' ')}`)
  }

  out.push(
    '',
    '== numbers: 10 digits starting with 0, and 13 digits ==',
    `  allowlist: the 3 fake numbers (counted only: ${totals.numberAllowed})`,
    `  not on the allowlist: ${totals.numberOther} (not judged real or fake; the owner looks at them privately)`,
  )
  for (const r of agg.list('number')) out.push(rowLine(r))

  const used = agg.usedEntries()
  out.push('', `== allowlisted by the owner (${agg.allowlistedCount()} findings set aside, ${used.length} entries used; each names one place) ==`)
  if (used.length === 0) out.push('  none')
  for (const { entry, count } of used) {
    out.push(`  ${entry.id}  ${entry.file}:${entry.line}@${entry.commit.slice(0, 7)}  reviewed ${entry.reviewed}: ${entry.reason}${count > 0 ? '' : ' (tree check only)'}`)
  }
  for (const e of agg.staleEntries()) {
    out.push(`  STALE (matches nothing now; check or remove it): ${e.id} ${e.file}:${e.line}@${e.commit.slice(0, 7)}`)
  }

  out.push(
    '',
    '== coverage ==',
    `  git: commits=${coverage.commits} refs=${coverage.refs} merge-commits=${coverage.mergeCommits} (merge results read as combined diffs) binary-changes=${coverage.binaryDiffs} unreachable-objects=${coverage.unreachableObjects}`,
  )
  for (const g of coverage.github) {
    out.push(`  GitHub ${g.name}: ${g.error === undefined ? `scanned=${g.scanned}` : `FAILED (${g.error})`}`)
  }

  const missing = [...coverage.notScanned]
  if (coverage.shallow) missing.push('history before the shallow boundary (this clone is shallow)')
  if (coverage.unreachableObjects > 0) {
    if (coverage.unreachableUnread === undefined) missing.push(`${coverage.unreachableObjects} unreachable git objects (no ref points to them)`)
    else if (coverage.unreachableUnread > 0) missing.push(`${coverage.unreachableUnread} unreachable git objects not read as text (trees, binary files)`)
  }
  if (coverage.binaryDiffs > 0) missing.push(`${coverage.binaryDiffs} binary file changes (content not read as text)`)
  for (const g of coverage.github) if (g.error !== undefined) missing.push(`GitHub ${g.name} (the request failed)`)
  missing.push(...NOT_SCANNED_ALWAYS)
  out.push('', 'NOT SCANNED:', ...missing.map((m) => `  - ${m}`))
  out.push('', 'MANUAL CHECK (only the owner can look; nothing here reaches it):', ...MANUAL_CHECKS.map((m) => `  - ${m}`))
  out.push('', 'A scan that finds nothing is not a proof that nothing leaked.')

  if (totals.secret > 0) {
    out.push(
      '',
      `STOP: ${totals.secret} possible secret(s) at the positions above. Do not rewrite history. ` +
        'Report the positions to the owner, who decides whether to rotate the key.',
    )
  }
  return out.join('\n')
}
