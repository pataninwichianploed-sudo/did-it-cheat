# did-it-cheat

**Your AI says the tests pass. Did it fix the bug, or the tests?**

A skill and a one-file checker that reads a diff and points to the places where a check got weaker: tests deleted or skipped, exact assertions made vague, errors swallowed, linters silenced, CI that can no longer fail, code that behaves differently under test.

Real output, on a small change that "fixes" a failing tax test:

```text
# did-it-cheat

2 changed file(s), 3 place(s) to read.

1. **high** `test-skipped` cart.test.js:1
   A test is now skipped, or only some tests will run.
   > it.skip('charges tax', () => {

2. **high** `assertion-loosened` cart.test.js:2
   An exact check was replaced by a vaguer one.
   > expect(total(100)).toBe(107);  ->  expect(total(100)).toBeDefined();

3. **medium** `error-swallowed` cart.js:2
   An error is caught and thrown away, so failures will look like success.
   > catch {}

Not checked: whether the code is correct, whether tests pass, or anything outside this diff. No finding does not mean safe to merge.
```

## Use it

As a Claude Code skill (then ask "did it cheat?"):

```bash
git clone https://github.com/pataninwichianploed-sudo/did-it-cheat ~/.claude/skills/did-it-cheat
```

From the command line, inside your repository:

```bash
npx github:pataninwichianploed-sudo/did-it-cheat              # uncommitted work
npx github:pataninwichianploed-sudo/did-it-cheat main...HEAD  # a branch
```

In CI, add `--fail-on-high` to stop the build on the serious kind. `--json` gives machine-readable output.

It only reads text. It never runs code from the diff and sends nothing anywhere.

## How noisy is it?

Run on 114 recent single-parent commits of Express, Flask, Vite, Requests and Axios (26 December 2026), it flagged 6 commits with 14 places:

- 6 lost tests or assertions, in commits that reworked the code under test
- 5 newly added `# type: ignore`, `# noqa` or `@ts-expect-error` comments
- 3 empty `catch` blocks with a comment explaining why (reported as low)

Each pointed at something that really changed. None looked like cheating, which is what you would expect from well-reviewed projects. A finding means **read this**, not **someone cheated**.

How many real cheats it catches has not been measured. The planted examples in `tests/` were written together with the rules.

## What it misses

It matches patterns. It will not notice a mock that replaces the thing under test, an answer hard-coded to fit the test input, a test that was weak from the start, or wrong code with no test. Counts are net per file, so removing a strong assertion while adding an unrelated easy one cancels out. Comments and strings that look like code can set it off. No finding does not mean safe to merge.

## Related

[catch-22](https://github.com/Maftuuh1922/catch-22-skill) overlaps a lot: its `c22 tamper` command flags many of the same test edits, it also finds tests that contradict each other, and it publishes benchmarks. Use it if you work in Python or JavaScript and want that depth. did-it-cheat is one file of JavaScript, reads any diff including a pasted one, and also looks at swallowed errors, silenced linters and lowered coverage thresholds. [make-no-mistakes](https://github.com/momomuchu/make-no-mistakes) locks tests before the agent starts.

MIT licence.
