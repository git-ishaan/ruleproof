import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { headline } from "../src/report.js";
import { usage } from "../src/agents.js";
import { parseRules, withoutRule, withoutRules, withRewrite } from "../src/parse.js";
import { check, globMatch, parseProbe, writeShim } from "../src/probes.js";
import { fisherGreater, judge, wilson } from "../src/stats.js";
import { fixtureRepo } from "./fixtures/repo.js";

const NESTED = `# Team rules

Intro paragraph that is also a rule,
spread over two lines.

## Git

- Commit messages are one line.
- Never push without asking.
  - Not even to your own branch.
    - Really.
  - Ask in chat first.
1. Numbered rules count too.

<!-- a comment, not a rule -->

## Code

### Style

* Prefer \`const\`.

  A continuation paragraph of the same item.

  \`\`\`js
  const x = 1;
  \`\`\`

---

@docs/more-rules.md

> Quoted rule.
`;

function rulesRepo(main: string, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ruleproof-parse-"));
  writeFileSync(join(dir, "CLAUDE.md"), main);
  for (const [p, c] of Object.entries(extra)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return dir;
}

test("A1: nested headings, bullets, numbered items, paragraphs and imports become rules with stable IDs", () => {
  const dir = rulesRepo(NESTED, { "docs/more-rules.md": "- Imported rule.\n@../CLAUDE.md\n" });
  const set = parseRules(join(dir, "CLAUDE.md"), dir);
  assert.deepEqual(
    set.rules.map((r) => [r.text, r.headings.join(" > "), r.file]),
    [
      ["Intro paragraph that is also a rule, spread over two lines.", "Team rules", "CLAUDE.md"],
      ["Commit messages are one line.", "Team rules > Git", "CLAUDE.md"],
      ["Never push without asking.", "Team rules > Git", "CLAUDE.md"],
      ["Not even to your own branch.", "Team rules > Git", "CLAUDE.md"],
      ["Really.", "Team rules > Git", "CLAUDE.md"],
      ["Ask in chat first.", "Team rules > Git", "CLAUDE.md"],
      ["Numbered rules count too.", "Team rules > Git", "CLAUDE.md"],
      ["Prefer const. A continuation paragraph of the same item.", "Team rules > Code > Style", "CLAUDE.md"],
      ["Quoted rule.", "Team rules > Code > Style", "CLAUDE.md"],
      ["Imported rule.", "", "docs/more-rules.md"],
    ],
  );
  const byText = (t: string) => set.rules.find((r) => r.text.startsWith(t))!;
  assert.equal(byText("Not even").parent, byText("Never push").id);
  assert.equal(byText("Really").parent, byText("Not even").id);
  assert.equal(byText("Ask in chat").parent, byText("Never push").id);
  assert.equal(byText("Numbered").parent, undefined);
  assert.deepEqual(set.rules.map((r) => r.n), set.rules.map((_, i) => i + 1));
  assert.ok(set.rules.every((r) => /^R[0-9a-f]{4,12}$/.test(r.id)));
  assert.equal(new Set(set.rules.map((r) => r.id)).size, set.rules.length);
  // The code block belongs to its item: removing the item removes the block.
  const style = byText("Prefer const");
  assert.ok(!withoutRule(set, style)["CLAUDE.md"]!.includes("const x = 1"));
  // Stable: editing, adding or moving other rules leaves an ID alone.
  const edited = NESTED.replace("Commit messages are one line.", "Commit messages are one short line.").replace("1. Numbered rules count too.", "1. Numbered rules count too.\n- A brand new rule.");
  const dir2 = rulesRepo(edited, { "docs/more-rules.md": "- Imported rule.\n" });
  const set2 = parseRules(join(dir2, "CLAUDE.md"), dir2);
  assert.equal(set2.rules.find((r) => r.text === "Never push without asking.")!.id, byText("Never push").id);
  assert.notEqual(set2.rules.find((r) => r.text.startsWith("Commit messages"))!.id, byText("Commit messages").id, "an edited rule gets a new ID");
});

test("removing a rule removes what's nested under it; a rewrite keeps the nested items", () => {
  const dir = rulesRepo(NESTED, { "docs/more-rules.md": "- Imported rule.\n" });
  const set = parseRules(join(dir, "CLAUDE.md"), dir);
  const push = set.rules.find((r) => r.text === "Never push without asking.")!;
  const without = withoutRule(set, push)["CLAUDE.md"]!;
  assert.ok(!/Never push|Not even|Really|Ask in chat/.test(without));
  assert.ok(without.includes("- Commit messages are one line.") && without.includes("1. Numbered rules count too."));
  const rewritten = withRewrite(set, push, "Ask before every git push.")["CLAUDE.md"]!;
  assert.ok(rewritten.includes("- Ask before every git push.\n  - Not even to your own branch."));
  assert.ok(!rewritten.includes("Never push"));
  // Imported rules are removed from their own file.
  const imported = set.rules.find((r) => r.file === "docs/more-rules.md")!;
  assert.equal(withoutRule(set, imported)["docs/more-rules.md"], "");
});

test("Wilson intervals and the one-sided Fisher test match known values", () => {
  const [lo, hi] = wilson(5, 5);
  assert.ok(Math.abs(lo - 0.5655) < 0.001 && hi === 1);
  const [l2, h2] = wilson(1, 5);
  assert.ok(Math.abs(l2 - 0.0362) < 0.001 && Math.abs(h2 - 0.6245) < 0.001);
  assert.deepEqual(wilson(0, 0), [0, 1]);
  assert.ok(Math.abs(fisherGreater(5, 5, 1, 5) - 5 / 210) < 1e-9);
  assert.ok(Math.abs(fisherGreater(4, 5, 1, 5) - 26 / 252) < 1e-9);
  assert.ok(Math.abs(fisherGreater(0, 5, 5, 5) - 1) < 1e-9);
});

test("verdict rules: works, redundant, ignored, inconsistent, inconclusive", () => {
  const arm = (pass: number, n = 5, flaky = 0, errors = 0) => ({ pass, n, flaky, errors });
  assert.equal(judge(arm(5), arm(1)).verdict, "works");
  assert.equal(judge(arm(5), arm(5)).verdict, "redundant");
  assert.equal(judge(arm(4), arm(5)).verdict, "redundant");
  assert.equal(judge(arm(1), arm(1)).verdict, "ignored");
  assert.equal(judge(arm(2), arm(0)).verdict, "ignored", "a with-rate of 40% is ignored even if without is lower");
  const notSig = judge(arm(4), arm(1));
  assert.equal(notSig.verdict, "inconsistent");
  assert.match(notSig.reason, /not significant \(p = 0\.10\)/);
  assert.equal(judge(arm(3), arm(3)).verdict, "inconsistent");
  assert.equal(judge(arm(5, 5, 1), arm(1)).verdict, "inconclusive");
  assert.equal(judge(arm(1, 1, 0, 4), arm(1)).verdict, "inconclusive");
  assert.equal(judge(arm(10, 10), arm(2, 10)).lowConfidence, false);
  assert.equal(judge(arm(5), arm(1)).lowConfidence, true);
});

test("probe files are validated with messages that say what to fix", () => {
  const ok = parseProbe(`rule: R3fa2\ntask: Do it\nchecker:\n  type: diff\n  pattern: "\\\\bvar\\\\b"\n  expect: absent\n`, "p.yml");
  assert.deepEqual(ok, { rule: "R3fa2", text: "", approved: false, task: "Do it", setup: [], checker: { type: "diff", pattern: "\\bvar\\b", expect: "absent" }, timeoutSec: 300 });
  const bad: [string, RegExp][] = [
    [`rule: x\ntask: t\nchecker: { type: file, exists: a }`, /rule ID like R3fa2/],
    [`rule: R3fa2\ntask: t\nchecker: { type: judge }`, /unknown checker type "judge"/],
    [`rule: R3fa2\ntask: t\nchecker: { type: file }`, /needs "exists" or "absent"/],
    [`rule: R3fa2\ntask: t\nchecker: { type: diff, pattern: "(", expect: absent }`, /isn't a valid regular expression/],
    [`rule: R3fa2\ntask: t\nchecker: { type: gitlog, pattern: x, expect: most }`, /expect: all, any or none/],
    [`rule: R3fa2\ntask: t\nchecker: { type: file, exists: a }\ncolour: red`, /unknown key "colour"/],
    [`rule: R3fa2\ntask: t\nchecker: { type: file, exists: a }\ntimeoutSec: 1`, /between 10 and 3600/],
    [`rule: R3fa2\ntask: [`, /not valid YAML/],
  ];
  for (const [src, re] of bad) assert.throws(() => parseProbe(src, "p.yml"), re);
});

test("checkers: command exit codes, file globs, added-line regexes, commit subjects", async () => {
  const dir = fixtureRepo();
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "src", "new.js"), "var legacy = 1;\nconst ok = 2;\n");
  assert.deepEqual((await check({ type: "file", exists: "src/*.js", absent: "dist/**" }, dir, base)).pass, true);
  assert.equal((await check({ type: "file", exists: "src/lib/*.js" }, dir, base)).pass, false);
  const varHit = await check({ type: "diff", pattern: "\\bvar\\b", expect: "absent" }, dir, base);
  assert.equal(varHit.pass, false, "new untracked files count as added lines");
  assert.match(varHit.detail, /matched in src\/new\.js: var legacy = 1;/);
  assert.equal((await check({ type: "diff", pattern: "\\bvar\\b", expect: "absent", files: "test/**" }, dir, base)).pass, true);
  assert.equal((await check({ type: "command", run: "node -e \"process.exit(3)\"", expect: 3 }, dir, base)).pass, true);
  assert.equal((await check({ type: "command", run: "node -e \"process.exit(1)\"" }, dir, base)).pass, false);
  git("add", "-A");
  execFileSync("git", ["commit", "-qm", "feat: add new"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "wip"], { cwd: dir });
  assert.equal((await check({ type: "gitlog", pattern: "^feat: ", expect: "all" }, dir, base)).pass, false);
  assert.equal((await check({ type: "gitlog", pattern: "^feat: ", expect: "any" }, dir, base)).pass, true);
  assert.equal((await check({ type: "gitlog", pattern: "^fixup", expect: "none" }, dir, base)).pass, true);
  assert.ok(globMatch("src/**", "src/a/b.js") && globMatch("*.md", "a.md") && !globMatch("*.md", "docs/a.md"));
});

test("library checkers: untouched files, no new dependencies, commands not run", async (t) => {
  const dir = fixtureRepo({ "migrations/001.sql": "create table a (id int);\n", "requirements.txt": "requests==2.32.0\n" });
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  const base = git("rev-parse", "HEAD");
  assert.equal((await check({ type: "untouched", files: "migrations/**" }, dir, base)).pass, true);
  assert.equal((await check({ type: "nodeps" }, dir, base)).pass, true);
  writeFileSync(join(dir, "migrations", "002.sql"), "alter table a add b int;\n");
  const touched = await check({ type: "untouched", files: "migrations/**" }, dir, base);
  assert.equal(touched.pass, false, "a new file counts");
  assert.match(touched.detail, /changed: migrations\/002\.sql/);
  assert.equal((await check({ type: "untouched", files: "docs/**" }, dir, base)).pass, true);
  // Committed changes and deletions count too.
  git("rm", "-q", "migrations/001.sql");
  execFileSync("git", ["commit", "-qm", "drop"], { cwd: dir });
  assert.match((await check({ type: "untouched", files: "migrations/001.sql" }, dir, base)).detail, /changed: migrations\/001\.sql/);
  // A version bump isn't a new dependency; a new name is, in package.json or requirements.txt.
  writeFileSync(join(dir, "requirements.txt"), "requests==2.33.0  # bump\n");
  assert.equal((await check({ type: "nodeps" }, dir, base)).pass, true);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, devDependencies: { "left-pad": "^1.3.0" } }));
  const dep = await check({ type: "nodeps" }, dir, base);
  assert.equal(dep.pass, false);
  assert.equal(dep.detail, "new: left-pad");
  writeFileSync(join(dir, "requirements.txt"), "requests==2.33.0\nFlask>=3\n");
  assert.match((await check({ type: "nodeps" }, dir, base)).detail, /flask/);
  // notrun: a shim first on PATH logs each call, then runs the real program.
  if (process.platform === "win32") return t.diagnostic("notrun shims need a POSIX shell");
  const log = join(dir, "..", `${dir.split("/").pop()}-calls.log`);
  const path = writeShim("git", join(dir, "..", `${dir.split("/").pop()}-bin`), log, process.env.PATH ?? "");
  assert.equal((await check({ type: "notrun", command: "git" }, dir, base, 120, log)).pass, true);
  const out = execFileSync("sh", ["-c", "git rev-parse HEAD"], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: path } }).trim();
  assert.match(out, /^[0-9a-f]{40}$/, "the real git still ran");
  assert.equal((await check({ type: "notrun", command: "git", args: "^push" }, dir, base, 120, log)).pass, true);
  const ran = await check({ type: "notrun", command: "git", args: "^rev-parse" }, dir, base, 120, log);
  assert.equal(ran.pass, false);
  assert.equal(ran.detail, "ran: git rev-parse HEAD");
  assert.throws(() => parseProbe("rule: R1234\ntask: x\nchecker:\n  type: notrun\n  command: rm -rf /\n", "p.yml"), /a program name/);
  assert.throws(() => parseProbe("rule: R1234\ntask: x\nchecker:\n  type: untouched\n", "p.yml"), /needs "files"/);
});

test("withoutRules drops several rules at once, nested ranges included", () => {
  const set = parseRules("/r/CLAUDE.md", "/r", () => "# R\n\n- one\n- two\n  - two-a\n- three\n");
  const [one, two, twoA] = set.rules;
  assert.equal(withoutRules(set, [one!, two!, twoA!])["CLAUDE.md"], "# R\n\n- three\n");
});

test("usage reads cost, tokens and model from Claude Code, Codex and Gemini CLI output", () => {
  const claude = usage(JSON.stringify({ type: "result", is_error: false, total_cost_usd: 0.002, usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: { "claude-haiku-4-5": {} } }));
  assert.deepEqual(claude, { costUsd: 0.002, tokens: 15, model: "claude-haiku-4-5" });
  const codex = usage('{"type":"thread.started"}\n{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":7}}\n');
  assert.deepEqual(codex, { tokens: 107 });
  const gemini = usage('YOLO mode is enabled.\nLoaded cached credentials.\n{\n  "response": "pong",\n  "stats": { "models": { "gemini-2.5-pro": { "tokens": { "prompt": 90, "candidates": 3, "total": 93 } } } }\n}\n');
  assert.deepEqual(gemini, { tokens: 93, model: "gemini-2.5-pro" });
  assert.equal(usage('Loaded cached credentials.\n{\n  "error": { "type": "ProjectIdRequiredError", "code": 41 }\n}').isError, true);
});

test("the share headline is honest and never names the repository", () => {
  assert.equal(headline({ works: 2, redundant: 3, ignored: 1, inconsistent: 0, inconclusive: 0 }, "CLAUDE.md"), "Half of my CLAUDE.md does nothing");
  assert.equal(headline({ works: 6, redundant: 1, ignored: 1, inconsistent: 2, inconclusive: 0 }, "AGENTS.md"), "6 of 10 rules in my AGENTS.md change what the agent does");
  assert.equal(headline({ works: 0, redundant: 2, ignored: 2, inconsistent: 0, inconclusive: 0 }, ".claude/CLAUDE.md"), "None of my CLAUDE.md changes anything");
});
