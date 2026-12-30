// T9.2 part B1: looks for secrets in the git history and in GitHub text.
// Run: npm run secrets:scan
//   --no-gh            skip the GitHub part (PR, issue and comment text)
//   --repo-dir <dir>   scan another repository (the tests use a temp one)
//   --allowlist <file> findings the owner has reviewed, each bound to one place
//                      (default: scripts/secret-scan-allowlist.json, only when
//                      this repository itself is scanned)
//
// It COUNTS. The report holds numbers, file names, line numbers and commit ids;
// the text of a match is dropped inside scanLine() and never reaches this file.
// Read-only: it only reads from git, and from GitHub with GET requests (gh api).
//   exit 0: nothing secret-like found (this is NOT a proof, see "NOT SCANNED")
//   exit 2: something secret-like found: STOP, tell the owner, rotate; never
//           rewrite history on your own.
//
// Node 24 runs the .ts core directly (types are stripped).

import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ASSIGNMENT_GREP,
  Aggregator,
  GIT_LOG_FORMAT,
  PatchScanner,
  formatReport,
  lineHash,
  parseAllowlist,
  scanLine,
  scanText,
} from './secret-scan-core.ts';

const execFileAsync = promisify(execFile);

const args = process.argv.slice(2);
const skipGithub = args.includes('--no-gh');
const dirIndex = args.indexOf('--repo-dir');
const repoDir = dirIndex === -1 ? process.cwd() : args[dirIndex + 1];
if (dirIndex !== -1 && !repoDir) {
  console.error('FAIL --repo-dir needs a folder');
  process.exit(1);
}

/** Runs git in the repository and returns stdout. stderr is dropped: it can echo paths and values. */
function git(gitArgs, { allowFail = false, input } = {}) {
  try {
    return execFileSync('git', ['-C', repoDir, '-c', 'core.quotepath=false', ...gitArgs], {
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
      input,
    });
  } catch (error) {
    if (allowFail) return typeof error.stdout === 'string' ? error.stdout : '';
    throw new Error(`git ${gitArgs[0]} failed`);
  }
}

const allowIndex = args.indexOf('--allowlist');
const defaultAllow = join(dirname(fileURLToPath(import.meta.url)), 'secret-scan-allowlist.json');
const allowPath = allowIndex !== -1 ? args[allowIndex + 1] : dirIndex === -1 && existsSync(defaultAllow) ? defaultAllow : undefined;
if (allowIndex !== -1 && !allowPath) {
  console.error('FAIL --allowlist needs a file');
  process.exit(1);
}
let allowEntries = [];
if (allowPath !== undefined) {
  try {
    allowEntries = parseAllowlist(JSON.parse(readFileSync(allowPath, 'utf8')));
  } catch (error) {
    // the message names the entry number, never a value; a JSON syntax error is reduced to a fixed text
    console.error(`FAIL ${error instanceof SyntaxError ? 'allowlist: not valid JSON' : error.message}`);
    process.exit(1);
  }
}

const agg = new Aggregator(allowEntries);

// --- 1. the history: every added line, every commit message, every ref -----------

async function scanHistory() {
  const scanner = new PatchScanner((found) => agg.add(found));
  const child = spawn(
    'git',
    ['-C', repoDir, '-c', 'core.quotepath=false', 'log', '--all', '-p', '--cc', '--no-color', '--no-ext-diff', '--no-textconv', GIT_LOG_FORMAT],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of lines) scanner.feed(line);
  scanner.finish();
  const code = await new Promise((resolve) => child.on('close', resolve));
  if (code !== 0) throw new Error('git log failed');
  return scanner.stats;
}

// --- 2. every commit tree, for the assignment names ---------------------------------

function checkAssignments(commits) {
  const result = { commitsChecked: commits.length, commitsWithNames: 0, lines: 0, referenceForm: 0, emptyValue: 0, notReferenceForm: 0, allowlisted: 0, examples: [], files: [] };
  const withNames = new Set();
  const perFile = new Map();
  for (let i = 0; i < commits.length; i += 50) {
    const chunk = commits.slice(i, i + 50);
    const out = git(['grep', '-I', '-n', '-E', '-e', ASSIGNMENT_GREP, ...chunk], { allowFail: true });
    for (const row of out.split('\n')) {
      const m = /^([0-9a-f]{40}):(.*?):(\d+):(.*)$/.exec(row);
      if (!m) continue;
      const [, commit, file, lineNo, content] = m;
      withNames.add(commit);
      result.lines += 1;
      const kinds = scanLine(content).filter((f) => f.id === 'assigned_value').map((f) => f.kind);
      const entry = perFile.get(file) ?? { file, commitSet: new Set(), lines: 0, referenceForm: 0, emptyValue: 0, notReferenceForm: 0 };
      perFile.set(file, entry);
      entry.commitSet.add(commit);
      entry.lines += 1;
      const reviewed = kinds.includes('secret')
        ? allowEntries.find((e) => e.id === 'assigned_value' && e.file === file && e.lineSha256 === lineHash(content))
        : undefined;
      if (reviewed !== undefined) {
        agg.markUsed(reviewed, 0);
        result.allowlisted += 1;
        entry.allowlisted = (entry.allowlisted ?? 0) + 1;
      } else if (kinds.length === 0) {
        result.emptyValue += 1;
        entry.emptyValue += 1;
      } else if (kinds.every((k) => k === 'reference')) {
        result.referenceForm += 1;
        entry.referenceForm += 1;
      } else {
        result.notReferenceForm += 1;
        entry.notReferenceForm += 1;
        if (result.examples.length < 20) result.examples.push(`${file}:${lineNo}@${commit.slice(0, 7)}`);
      }
    }
  }
  result.commitsWithNames = withNames.size;
  result.files = [...perFile.values()].map(({ commitSet, ...rest }) => ({ ...rest, commits: commitSet.size }));
  return result;
}

// --- 2b. objects no ref points to: blobs, commits and tags are read as text -----------

function scanUnreachable() {
  const ids = git(['fsck', '--unreachable', '--no-reflogs', '--no-progress'], { allowFail: true })
    .split('\n')
    .map((l) => /^unreachable (blob|commit|tag|tree) ([0-9a-f]{40})$/.exec(l))
    .filter(Boolean)
    .map((m) => m[2]);
  let unread = 0;
  if (ids.length === 0) return { total: 0, unread };
  let buf;
  try {
    buf = execFileSync('git', ['-C', repoDir, 'cat-file', '--batch'], {
      input: ids.join('\n') + '\n',
      maxBuffer: 1024 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    return { total: ids.length, unread: ids.length };
  }
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) break;
    const header = buf.subarray(pos, nl).toString('latin1').split(' ');
    if (header.length < 3) {
      unread += 1;
      pos = nl + 1;
      continue;
    }
    const [sha, type, sizeText] = header;
    const size = Number.parseInt(sizeText, 10);
    const body = buf.subarray(nl + 1, nl + 1 + size);
    pos = nl + 1 + size + 1;
    if (type === 'tree' || body.includes(0)) {
      unread += 1;
      continue;
    }
    const file = `(unreachable ${type} ${sha.slice(0, 7)})`;
    body
      .toString('utf8')
      .split('\n')
      .forEach((text, i) => {
        for (const f of scanLine(text.replace(/\r$/, ''))) agg.add({ ...f, source: 'unreachable', file, line: i + 1, lineSha256: lineHash(text) });
      });
  }
  return { total: ids.length, unread };
}

// --- 3. GitHub text (read-only GET requests through gh) -----------------------------

function gh(ghArgs) {
  return execFileAsync('gh', ['api', '--paginate', ...ghArgs], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  }).then((r) => r.stdout);
}

function jsonLines(text) {
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l));
}

function scanGithubText(where, text) {
  if (typeof text !== 'string' || text === '') return;
  for (const f of scanText(text)) agg.add({ ...f, source: 'github', file: where });
}

async function scanGithub() {
  const report = [];
  const notScanned = [];
  let slug;
  try {
    const out = await execFileAsync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: repoDir, encoding: 'utf8' });
    slug = out.stdout.trim();
  } catch {
    report.push({ name: 'repository lookup', scanned: 0, error: 'gh is not signed in or the repository is not on GitHub' });
    return { report, notScanned };
  }

  const source = async (name, endpoint, each) => {
    try {
      const items = jsonLines(await gh([`repos/${slug}/${endpoint}`, '--jq', '.[] | @json']));
      for (const item of items) each(item);
      report.push({ name, scanned: items.length });
      return items;
    } catch {
      report.push({ name, scanned: 0, error: 'request failed' });
      return [];
    }
  };
  const last = (url) => String(url ?? '').split('/').pop();

  const issues = await source('issues and PRs (title, body)', 'issues?state=all&per_page=100', (i) => {
    scanGithubText(`#${i.number}:title`, i.title);
    scanGithubText(`#${i.number}:body`, i.body);
  });
  await source('issue and PR comments', 'issues/comments?per_page=100', (c) => scanGithubText(`#${last(c.issue_url)}:comment-${c.id}`, c.body));
  await source('PR review comments', 'pulls/comments?per_page=100', (c) => scanGithubText(`#${last(c.pull_request_url)}:review-comment-${c.id}`, c.body));
  await source('commit comments', 'comments?per_page=100', (c) => scanGithubText(`commit-comment-${c.id}`, c.body));
  await source('releases', 'releases?per_page=100', (r) => {
    scanGithubText(`release-${r.id}:name`, r.name);
    scanGithubText(`release-${r.id}:body`, r.body);
  });

  // PR reviews: one request per PR, four at a time
  const prs = issues.filter((i) => i.pull_request).map((i) => i.number);
  let reviews = 0;
  let failed = 0;
  for (let i = 0; i < prs.length; i += 4) {
    await Promise.all(
      prs.slice(i, i + 4).map(async (n) => {
        try {
          const items = jsonLines(await gh([`repos/${slug}/pulls/${n}/reviews?per_page=100`, '--jq', '.[] | @json']));
          for (const r of items) scanGithubText(`#${n}:review-${r.id}`, r.body);
          reviews += items.length;
        } catch {
          failed += 1;
        }
      }),
    );
  }
  report.push({ name: `PR reviews (${prs.length} PRs)`, scanned: reviews, ...(failed > 0 ? { error: `${failed} requests failed` } : {}) });

  // PR heads GitHub keeps outside branches: scanned only if this clone already has them
  try {
    const refs = (await execFileAsync('git', ['-C', repoDir, 'ls-remote', 'origin', 'refs/pull/*/head'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout
      .split('\n')
      .map((l) => l.split('\t')[0])
      .filter(Boolean);
    const check = git(['cat-file', '--batch-check'], { allowFail: true, input: refs.join('\n') + '\n' });
    const missing = check.split('\n').filter((l) => l.endsWith(' missing')).length;
    if (missing > 0) notScanned.push(`${missing} of ${refs.length} GitHub PR head commits are not in this clone (git fetch of refs/pull/* would bring them)`);
    report.push({ name: `PR head refs (${refs.length})`, scanned: refs.length - missing });
  } catch {
    report.push({ name: 'PR head refs', scanned: 0, error: 'request failed' });
  }
  return { report, notScanned };
}

// --- run ---------------------------------------------------------------------------------

const stats = await scanHistory();
const commits = git(['rev-list', '--all']).split('\n').filter(Boolean);
const unreachable = scanUnreachable();
const coverage = {
  commits: stats.commits,
  refs: git(['for-each-ref', '--format=%(refname)']).split('\n').filter(Boolean).length,
  shallow: git(['rev-parse', '--is-shallow-repository']).trim() === 'true',
  mergeCommits: Number.parseInt(git(['rev-list', '--all', '--merges', '--count']).trim(), 10) || 0,
  binaryDiffs: stats.binaryDiffs,
  unreachableObjects: unreachable.total,
  unreachableUnread: unreachable.unread,
  github: [],
  notScanned: [],
  assignmentCheck: checkAssignments(commits),
};

if (stats.commits !== commits.length) {
  coverage.notScanned.push(`the log parser saw ${stats.commits} commits but git lists ${commits.length}`);
}

if (skipGithub) {
  coverage.notScanned.push('GitHub issues, PR and comment text, releases (skipped by --no-gh)');
} else {
  const github = await scanGithub();
  coverage.github = github.report;
  coverage.notScanned.push(...github.notScanned);
}

console.log(formatReport(agg, coverage));
process.exit(agg.totals().secret > 0 ? 2 : 0);
