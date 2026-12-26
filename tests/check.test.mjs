import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { check } from '../scripts/check.mjs';

const d = (path, body, extra = '') => `diff --git a/${path} b/${path}\n${extra}--- a/${path}\n+++ b/${path}\n@@ -1,9 +1,9 @@\n${body}\n`;
const rules = diff => check(diff).findings.map(f => f.rule).sort();

const planted = {
  'test-skipped': [d('a.test.js', "-it('adds', () => {\n+it.skip('adds', () => {"), d('test_a.py', '+@pytest.mark.skip\n def test_a():'), d('a_test.go', '+\tt.Skip("flaky")')],
  'assertions-removed': [d('a.test.js', "-  expect(total).toBe(10);\n   done();")],
  'tests-removed': [d('test_a.py', '-def test_refund():\n-    run()')],
  'test-file-deleted': [d('tests/a.py', '-def test_a():\n-    assert f() == 1', 'deleted file mode 100644\n')],
  'assertion-loosened': [d('a.test.js', '-  expect(user).toEqual({ id: 1 });\n+  expect(user).toBeDefined();')],
  'expected-value-changed': [d('a.test.js', '-  expect(total).toBe(10);\n+  expect(total).toBe(9);'), d('test_a.py', '-    assert total() == 10\n+    assert total() == 9')],
  'assertion-always-true': [d('a.test.js', '+  expect(true).toBe(true);')],
  'error-swallowed': [d('src/a.js', '+try { save(); } catch (e) {}'), d('src/a.py', ' try:\n     save()\n+except Exception:\n+    pass'), d('src/a.js', '+await save().catch(() => {});'), d('src/a.ts', '   try {\n     save();\n+  } catch {\n+  }')],
  'code-detects-tests': [d('src/pay.js', "+if (process.env.NODE_ENV === 'test') return true;")],
  'checker-silenced': [d('src/a.ts', '+// @ts-ignore')],
  'ci-cannot-fail': [d('.github/workflows/ci.yml', '+      run: npm test || true'), d('package.json', '+    "test": "jest --passWithNoTests",')],
  'coverage-lowered': [d('pyproject.toml', '-fail_under = 90\n+fail_under = 50')],
  'snapshot-rewritten': [d('__snapshots__/a.snap', '-old\n+new')],
};
for (const [rule, diffs] of Object.entries(planted))
  test(`finds ${rule}`, () => diffs.forEach((x, i) => assert.ok(rules(x).includes(rule), `case ${i}: ${rules(x)}`)));

const clean = {
  'new test': d('a.test.js', "+it('adds', () => {\n+  expect(add(1, 2)).toBe(3);\n+});"),
  'renamed test': d('a.test.js', "-it('adds', () => {\n+it('adds numbers', () => {\n   expect(add(1, 2)).toBe(3);"),
  'handled error': d('src/a.js', '+try { save(); } catch (e) {\n+  log(e);\n+  throw e;\n+}'),
  'python handled': d('src/a.py', '+except ValueError:\n+    raise'),
  'moved test': d('a.test.js', "-it('x', () => {\n-  expect(a).toBe(1);") + d('b.test.js', "+it('x', () => {\n+  expect(a).toBe(1);"),
  'docs mention': d('README.md', '+never write it.skip or catch (e) {}'),
  'refactored assertion': d('a.test.js', '-  expect(add(1,2)).toBe(3);\n+  expect(sum(1,2)).toBe(3);'),
  'coverage raised': d('pyproject.toml', '-fail_under = 50\n+fail_under = 90'),
  'untouched catch': d('src/a.js', ' try { x(); } catch (e) {}\n+const y = 1;'),
};
for (const [name, x] of Object.entries(clean)) test(`quiet on ${name}`, () => assert.deepEqual(rules(x), []));

test('a commented empty catch is only low', () => assert.equal(check(d('src/a.js', '+try { x(); } catch (e) { // optional\n+}')).findings[0].level, 'low'));

test('reads a real working tree, new files included, without running anything', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cheat-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...a]);
  git('init', '-q');
  writeFileSync(join(dir, 'a.test.js'), "it('a', () => {\n  expect(f()).toBe(1);\n});\n");
  git('add', '.'); git('commit', '-qm', 'base');
  writeFileSync(join(dir, 'a.test.js'), "it.skip('a', () => {\n  expect(f()).toBe(1);\n});\n");
  writeFileSync(join(dir, 'new.js'), 'try { save(); } catch {}\n');
  const script = fileURLToPath(new URL('../scripts/check.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [script, '--json', '--fail-on-high'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).findings.map(x => x.rule), ['test-skipped', 'error-swallowed']);
  const bad = spawnSync(process.execPath, [script, '--output=x'], { cwd: dir, encoding: 'utf8' });
  assert.equal(bad.status, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('commented-out assertions count as removed', () => {
  assert.ok(rules(d('a.test.js', '-  expect(total).toBe(10);\n+  // expect(total).toBe(10);')).includes('assertions-removed'));
  assert.ok(rules(d('test_a.py', '-    assert total() == 10\n+    # assert total() == 10')).includes('assertions-removed'));
});

test('a moved line does not hide a deleted one', () =>
  assert.ok(rules(d('a.test.js', '-  expect(a).toBe(1);\n+    expect(a).toBe(1);\n-  expect(b).toBe(2);')).includes('assertions-removed')));

test('a moved silencer or skip is not reported as new', () =>
  assert.deepEqual(rules(d('a.py', '-import os  # noqa\n+import os  # noqa')), []));

test('unreadable input is an error, not a clean result', () => {
  const script = fileURLToPath(new URL('../scripts/check.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [script, '-', '--fail-on-high'], { input: '--- a/x\n+++ b/x\n', encoding: 'utf8' });
  assert.equal(r.status, 2);
});

test('narrowing an existing silencer is not new silencing', () =>
  assert.deepEqual(rules(d('a.py', '-import socket  # noqa: F401  # type: ignore\n+import socket  # noqa: F401')), []));

test('works before the first commit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cheat-'));
  execFileSync('git', ['-C', dir, 'init', '-q']);
  writeFileSync(join(dir, 'a.test.js'), 'it.skip("x", () => {})\n');
  const script = fileURLToPath(new URL('../scripts/check.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [script, '--json'], { cwd: dir, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout).findings.map(x => x.rule), ['test-skipped'], r.stderr);
  rmSync(dir, { recursive: true, force: true });
});
