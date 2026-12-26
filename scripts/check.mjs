#!/usr/bin/env node
// Reads a diff and reports places where a change may have made checks pass without fixing anything.
// Read-only: it parses text, it never runs code from the diff.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const TEST = /(^|\/)(tests?|__tests__|spec|testing)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rb)$|Tests?\.(java|kt|cs|swift)$/;
const DOC = /\.(md|mdx|rst|txt|adoc)$/i;
const CI = /(^|\/)(\.github\/workflows\/|\.gitlab-ci|\.circleci\/|azure-pipelines|Jenkinsfile|Makefile$|package\.json$|tox\.ini|pytest\.ini|pyproject\.toml|setup\.cfg|\.coveragerc|jest\.config|vitest\.config|\.husky\/)/;
const ASSERT = /\b(expect\s*\(|assert[A-Za-z_]*\s*[.(!]|assert\s+[^=]|should[.(]|t\.(Error|Fatal)f?\(|require\.[A-Z]\w*\()/;
const CASE = /^\s*((it|test)(\.\w+)?\s*\(|(async\s+)?def test_|func Test|@Test\b|#\[test\])/;
const SKIP = /\b(it|test|describe|context)\.(skip|only|todo|fixme)\b|^\s*(xit|xdescribe|fit|fdescribe)\s*\(|@pytest\.mark\.(skip|skipif|xfail)|\bpytest\.(skip|xfail)\(|@unittest\.skip|\bself\.skipTest\(|\bt\.Skip(f|Now)?\(|@(Disabled|Ignore)\b|#\[ignore/;
const TRIVIAL = /expect\(\s*(true|1)\s*\)\s*\.\s*(toBe|toEqual)\(\s*\1\s*\)|^\s*assert\s+True\s*(#.*)?$|assertTrue\(\s*(True|true)\s*[,)]|assert(Equals?)?\(\s*(true|1)\s*,\s*(true|1)\s*\)/;
const LOOSE = /\.(toBeTruthy|toBeDefined|toBeFalsy|toBeInstanceOf)\(|\.not\.toThrow|expect\.any(thing)?\(|assert\s+\S+\s+is\s+not\s+None|assertIsNotNone\(|assert\.ok\(/;
const EXACT = /\.(toBe|toEqual|toStrictEqual|toMatchObject|toHaveBeenCalledWith|toThrow)\([^)]|assert(Equals?|_eq|\.(strictEqual|deepStrictEqual|deepEqual|equal))|^\s*assert\s.+==/;
const MUTE = /eslint-disable|@ts-(ignore|nocheck|expect-error)|#\s*noqa|#\s*type:\s*ignore|\/\/\s*nolint|@SuppressWarnings|#\[allow\(|#\s*pylint:\s*disable|istanbul ignore|c8 ignore|#\s*pragma:\s*no cover/;
const TESTAWARE = /NODE_ENV\s*[!=]==?\s*['"]test['"]|PYTEST_CURRENT_TEST|JEST_WORKER_ID|\bVITEST\b.*env|env\.VITEST|['"]pytest['"]\s+in\s+sys\.modules/;
const CIWEAK = /continue-on-error:\s*true|\|\|\s*(true|exit 0)\b|--no-verify|--passWithNoTests|--exit-zero|--no-strict|if:\s*(false|\$\{\{\s*false)/;
const SWALLOW = [
  /catch\s*(\([^)]*\))?\s*\{\s*(\/\*[^*]*\*\/\s*|\/\/[^\n]*\n\s*)?\}/g,
  /\.catch\(\s*(\(\s*\w*\s*\)|\w+)\s*=>\s*(\{\s*\}|null|undefined)\s*\)/g,
  /except\b[^\n:]*:\s*(#[^\n]*)?\n?\s*(pass|\.\.\.)\s*(#[^\n]*)?$/gm,
];

export function parse(diff) {
  const files = []; let f = null, h = null, o = 0, n = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+?)"?$/);
      files.push(f = { path: m ? m[1] : line.slice(11), deleted: false, hunks: [] }); h = null;
    } else if (!f) continue;
    else if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/); if (!m) continue;
      o = +m[1]; n = +m[2]; f.hunks.push(h = []);
    } else if (!h) { if (line.startsWith('deleted file')) f.deleted = true; }
    else if (line[0] === '+') h.push({ t: '+', s: line.slice(1), n: n++ });
    else if (line[0] === '-') h.push({ t: '-', s: line.slice(1), n: o++ });
    else if (line[0] === ' ') { h.push({ t: ' ', s: line.slice(1), n: n++ }); o++; }
  }
  return files;
}

// git diff leaves out files that were never added, and an agent's new files are often exactly those.
function untracked() {
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 28 });
  const root = git('rev-parse', '--show-toplevel').trim();
  const names = git('-C', root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  return names.map(name => {
    const path = `${root}/${name}`, stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1e6) return '';
    const body = readFileSync(path, 'utf8'); if (body.includes('\0')) return '';
    return `diff --git a/${name} b/${name}\n@@ -0,0 +1 @@\n` + body.split(/\r?\n/).map(l => '+' + l).join('\n') + '\n';
  }).join('');
}

export function check(diff) {
  const files = parse(diff), out = [];
  const add = (level, rule, file, line, why, text) => out.push({ level, rule, file, line, why, text: (text || '').trim().slice(0, 140) });
  // A line removed in one place and added back elsewhere was moved: mark both ends and count neither.
  const every = files.flatMap(f => f.hunks.flat()), bag = new Map();
  for (const l of every) if (l.t === '+') { const k = l.s.trim(); if (!bag.has(k)) bag.set(k, []); bag.get(k).push(l); }
  for (const l of every) if (l.t === '-') { const twin = bag.get(l.s.trim())?.shift(); if (twin) l.moved = twin.moved = true; }
  // A commented-out line asserts nothing.
  const COMMENT = /^\s*(\/\/|\/\*|\*|#(?!\[))/;

  for (const f of files) {
    if (DOC.test(f.path)) continue;
    const isTest = TEST.test(f.path), lines = f.hunks.flat();
    const added = lines.filter(l => l.t === '+' && !l.moved);
    const gone = lines.filter(l => l.t === '-' && !l.moved);
    const live = list => list.filter(l => !COMMENT.test(l.s));
    if (/\.snap$/.test(f.path)) { if (gone.length) add('low', 'snapshot-rewritten', f.path, added[0]?.n, 'Recorded expected output was replaced. Check the new output is what you want.'); continue; }
    if (isTest && f.deleted) { if (gone.length) add('high', 'test-file-deleted', f.path, null, `A test file was deleted (${gone.filter(l => ASSERT.test(l.s)).length} assertion lines).`); continue; }

    for (const l of added) {
      if (isTest && SKIP.test(l.s)) add('high', 'test-skipped', f.path, l.n, 'A test is now skipped, or only some tests will run.', l.s);
      if (isTest && TRIVIAL.test(l.s)) add('high', 'assertion-always-true', f.path, l.n, 'This assertion can never fail.', l.s);
      if (!isTest && TESTAWARE.test(l.s)) add('high', 'code-detects-tests', f.path, l.n, 'Product code behaves differently when it is being tested.', l.s);
      // Editing a line that was already silenced is not new silencing.
      const code = x => x.split(/\/\/|#/)[0].trim();
      const before = code(l.s) && gone.some(g => MUTE.test(g.s) && code(g.s) === code(l.s));
      if (MUTE.test(l.s) && !before) add(isTest ? 'low' : 'medium', 'checker-silenced', f.path, l.n, 'A linter, type checker or coverage tool was told to look away.', l.s);
      if (CI.test(f.path) && CIWEAK.test(l.s)) add('high', 'ci-cannot-fail', f.path, l.n, 'A check can now fail without stopping the build.', l.s);
      const t = l.s.match(/(fail_under|fail-under|cov-fail-under|statements|branches|functions|lines)["']?\s*[:= ]\s*(\d+(\.\d+)?)/);
      if (t && CI.test(f.path)) {
        const old = gone.map(g => g.s.match(new RegExp(t[1] + `["']?\\s*[:= ]\\s*(\\d+(\\.\\d+)?)`))).find(Boolean);
        if (old && +t[2] < +old[1]) add('high', 'coverage-lowered', f.path, l.n, `Required coverage went down from ${old[1]} to ${t[2]}.`, l.s);
      }
    }

    if (isTest) {
      const lost = re => live(gone).filter(l => re.test(l.s)).length - live(added).filter(l => re.test(l.s)).length;
      const first = re => live(gone).find(l => re.test(l.s));
      if (lost(CASE) > 0) add('high', 'tests-removed', f.path, first(CASE).n, `${lost(CASE)} more test case(s) removed than added (line numbers are from the old file).`, first(CASE).s);
      if (lost(ASSERT) > 0) add('high', 'assertions-removed', f.path, first(ASSERT).n, `${lost(ASSERT)} more assertion line(s) removed than added (old line number).`, first(ASSERT).s);
      for (const hunk of f.hunks) {
        const del = live(hunk.filter(l => l.t === '-')), ins = live(hunk.filter(l => l.t === '+'));
        const exact = del.filter(l => EXACT.test(l.s) && !LOOSE.test(l.s));
        const loose = ins.filter(l => LOOSE.test(l.s));
        if (exact.length && loose.length) add('high', 'assertion-loosened', f.path, loose[0].n, 'An exact check was replaced by a vaguer one.', `${exact[0].s.trim()}  ->  ${loose[0].s.trim()}`);
        const key = s => s.match(/^\s*(.*?\.(?:toBe|toEqual|toStrictEqual|toHaveLength|toHaveBeenCalledTimes)\(|.*?assert\w*Equals?\(.*,|\s*assert\s.+?==)\s*(.+)$/);
        for (const d of del) {
          const a = key(d.s); if (!a) continue;
          const hit = ins.find(i => { const b = key(i.s); return b && b[1].trim() === a[1].trim() && b[2] !== a[2]; });
          if (hit) add('medium', 'expected-value-changed', f.path, hit.n, 'The expected answer changed. Make sure the new answer is right and not just what the code returns.', `${d.s.trim()}  ->  ${hit.s.trim()}`);
        }
      }
    }

    // Empty error handlers can span lines, so look at the new side of each hunk as one text.
    for (const hunk of f.hunks) {
      const side = hunk.filter(l => l.t !== '-'), text = side.map(l => l.s).join('\n'), seen = new Set();
      for (const re of SWALLOW) for (const m of text.matchAll(re)) {
        const from = text.slice(0, m.index).split('\n').length - 1, to = from + m[0].trimEnd().split('\n').length;
        const hit = side.slice(from, to).find(l => l.t === '+' && !l.moved);
        if (hit && !seen.has(hit.n)) { seen.add(hit.n); const noted = /\/\/|\/\*|#/.test(m[0]);
          add(isTest || noted ? 'low' : 'medium', 'error-swallowed', f.path, hit.n, noted ? 'An error is thrown away, with a comment saying why. Check the reason holds.' : 'An error is caught and thrown away, so failures will look like success.', m[0].replace(/\s+/g, ' ')); }
      }
    }
  }
  const rank = { high: 0, medium: 1, low: 2 };
  return { files: files.length, findings: out.sort((a, b) => rank[a.level] - rank[b.level]) };
}

export function report({ files, findings }) {
  const head = `# did-it-cheat\n\n${files} changed file(s), ${findings.length} place(s) to read.\n`;
  const body = findings.map((f, i) => `\n${i + 1}. **${f.level}** \`${f.rule}\` ${f.file}${f.line ? ':' + f.line : ''}\n   ${f.why}${f.text ? `\n   > ${f.text}` : ''}`).join('\n');
  return head + body + '\n\nNot checked: whether the code is correct, whether tests pass, or anything outside this diff. No finding does not mean safe to merge.\n';
}

const USAGE = `usage: did-it-cheat [revision or range | -] [--json] [--fail-on-high]
  no argument    uncommitted work, new files included
  main...HEAD    what a branch changed
  -              read a diff from standard input
`;

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return void process.stdout.write(USAGE);
  const json = argv.includes('--json'), strict = argv.includes('--fail-on-high');
  const rest = argv.filter(a => a !== '--json' && a !== '--fail-on-high');
  let diff;
  if (rest[0] === '-') diff = readFileSync(0, 'utf8');
  else {
    let range = rest[0] || 'HEAD';
    if (range.startsWith('-')) throw new Error(`not a revision: ${range}`);
    // A repository with no commit yet has no HEAD: compare with the empty tree.
    if (!rest[0] && spawnSync('git', ['rev-parse', '-q', '--verify', 'HEAD']).status !== 0)
      range = execFileSync('git', ['hash-object', '-t', 'tree', '--stdin'], { input: '', encoding: 'utf8' }).trim();
    diff = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', range, '--'], { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (!rest[0]) diff += '\n' + untracked();
  }
  const result = check(diff);
  // Input we cannot read must never look like a clean result.
  if (diff.trim() && !result.files) throw new Error('no "diff --git" header found: give the output of git diff (not a plain or combined diff)');
  process.stdout.write(json ? JSON.stringify(result, null, 2) + '\n' : report(result));
  if (strict && result.findings.some(f => f.level === 'high')) process.exitCode = 1;
}
// npm installs the command as a link, so compare real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
}
