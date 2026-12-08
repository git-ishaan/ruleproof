import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.js";
import type { RunResult } from "../src/run.js";
import { fixtureRepo, PROBES } from "./fixtures/repo.js";

const FAKE = fileURLToPath(new URL("../../test/fixtures/fake-agent.mjs", import.meta.url));
const fakeCmd = `node "${FAKE}"`;

async function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, confirm?: boolean) {
  let stdout = "";
  let stderr = "";
  const code = await main(args, {
    stdout: (s) => (stdout += `${s}\n`),
    stderr: (s) => (stderr += `${s}\n`),
    env: { ...process.env, NO_COLOR: "1", ...env },
    cwd,
    isTTY: confirm !== undefined,
    ...(confirm !== undefined ? { confirm: async () => confirm } : {}),
  });
  return { code, stdout, stderr };
}

/** Hash of every file git can see, plus status: what a user would notice changing. */
function treeState(dir: string, ignore = /^ruleproof\/results\//): string {
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: dir, encoding: "utf8" }).split("\0").filter((f) => f && !ignore.test(f)).sort();
  const h = createHash("sha256");
  for (const f of files) h.update(`${f}\0${existsSync(join(dir, f)) ? readFileSync(join(dir, f)) : "deleted"}\0`);
  h.update(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: dir, encoding: "utf8" }).split("\n").filter((l) => !/ruleproof\/results\//.test(l)).join("\n"));
  h.update(execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }));
  return h.digest("hex");
}

/** A fixture repo after `init`, with the three fixture probes approved. */
async function prepared() {
  const dir = fixtureRepo();
  const init = await cli(["init", "--agent-cmd", fakeCmd], dir);
  assert.equal(init.code, 0, init.stderr);
  const rules = JSON.parse((await cli(["rules", "--json", "--agent-cmd", fakeCmd], dir)).stdout) as { id: string; text: string }[];
  const id = (t: string) => rules.find((r) => r.text.includes(t))!;
  const lib = id("src/lib/");
  const v = id("never var");
  const log = id("CHANGES.log");
  writeFileSync(join(dir, "ruleproof", "probes", `${lib.id}.yml`), PROBES.lib!(lib.id, lib.text));
  writeFileSync(join(dir, "ruleproof", "probes", `${v.id}.yml`), PROBES.var!(v.id, v.text));
  writeFileSync(join(dir, "ruleproof", "probes", `${log.id}.yml`), PROBES.log!(log.id, log.text));
  return { dir, lib, v, log, rules };
}

test("A2: init splits the rules and writes probe skeletons without starting any agent", async () => {
  const dir = fixtureRepo();
  const marker = join(dir, "..", `${dir.split(/[\\/]/).pop()}-agent-ran`);
  const r = await cli(["init", "--agent-cmd", fakeCmd], dir, { FAKE_MARKER: marker });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /ruleproof · CLAUDE\.md · 5 rules/);
  assert.match(r.stdout, /Wrote 5 probe skeletons to ruleproof\/probes\/\. Nothing has run\./);
  assert.match(r.stdout, /For 5 rules that's 75 agent runs/);
  assert.ok(!existsSync(marker), "no agent ran");
  assert.equal(readdirSync(join(dir, "ruleproof", "probes")).length, 5);
  assert.match(readFileSync(join(dir, "ruleproof", ".gitignore"), "utf8"), /^results\/$/m);
  // A second init keeps edited probes.
  const again = await cli(["init", "--agent-cmd", fakeCmd], dir);
  assert.match(again.stdout, /Wrote 0 probe skeletons .*\(5 already existed\)/);
  // Skeletons can't run.
  const run = await cli(["run", "--agent-cmd", fakeCmd, "--yes", "--budget", "1usd"], dir, { FAKE_MARKER: marker });
  assert.equal(run.code, 2);
  assert.match(run.stderr, /No approved probes to run\. 5 rules have no finished probe yet/);
  assert.ok(!existsSync(marker));
});

test("A3, A5, A6, A7, A8: a full run classifies the seeded rules, uses exact variants, shows counts and intervals, and leaves the working tree alone", async () => {
  const { dir, lib, v, log } = await prepared();
  const before = treeState(dir);
  const r = await cli(["run", "--agent-cmd", fakeCmd, "--trials", "3", "--yes", "--budget", "5usd", "--plain"], dir);
  assert.equal(r.code, 1, `exit 1 because a rule is ignored\n${r.stderr}`);
  assert.match(r.stdout, /Plan: 27 trials \(3 rules × 3 arms × 3 trials\) in disposable worktrees/);
  assert.match(r.stdout, /Estimate: ≈\$0\.00, ≈\d+ min/);
  assert.match(r.stdout, /3 trials per arm is low power/);
  // A6, A7 and a working rule, with raw counts (A5).
  assert.match(r.stdout, new RegExp(`\\[works\\] +1 +${lib.id} "Put every new function in its own file under …" +with: 3/3 {2}without: 0/3 {2}no rules: 0/3`));
  assert.match(r.stdout, new RegExp(`\\[redundant\\] +1 +${v.id} "Use const and let, never var\\." +with: 3/3 {2}without: 3/3`));
  assert.match(r.stdout, new RegExp(`\\[ignored\\] +1 +${log.id} "After finishing a task, append a line describ…" +with: 0/3 {2}without: 0/3`));
  assert.match(r.stdout, /Rules-file cost: ≈\d+ tokens per turn, removing redundant rules saves ≈\d+/);
  assert.match(r.stdout, /Low confidence: under 10 trials per arm/);
  assert.match(r.stdout, /27\/27 trials, 0 agent-minutes, \$0\.27 reported by the agent/);
  assert.match(r.stdout, /Report: ruleproof\/results\/[\w-]+\.html, card: ruleproof\/results\/[\w-]+-card\.svg/);
  // Intervals in the JSON and HTML (A5).
  const latest = await cli(["report", "--json", "--agent-cmd", fakeCmd], dir);
  const j = JSON.parse(latest.stdout);
  const works = j.verdicts.find((x: { rule: string }) => x.rule === lib.id);
  assert.deepEqual([works.verdict, works.with, works.without.pass], ["works", { pass: 3, n: 3, flaky: 0, errors: 0 }, 0]);
  assert.deepEqual(works.withCi, [0.439, 1]);
  assert.equal(works.p, 0.05);
  const results = join(dir, "ruleproof", "results");
  const id = readdirSync(results).find((f) => f.endsWith(".json"))!.replace(/\.json$/, "");
  const html = readFileSync(join(results, `${id}.html`), "utf8");
  assert.match(html, /3\/3 <span class="muted">44%–100%<\/span>/);
  assert.match(html, /<th aria-sort="none"><button type="button" data-col="0">Agent<\/button><\/th>/);
  const card = readFileSync(join(results, `${id}-card.svg`), "utf8");
  assert.match(card, /1 works/);
  assert.ok(!card.includes("CHANGES.log") && !card.includes(dir), "the card has no rule text or paths");
  // A3: every trial saw exactly its variant; "none" had no rules file at all.
  const run = JSON.parse(readFileSync(join(results, `${id}.json`), "utf8")) as RunResult;
  assert.equal(run.trials.length, 27);
  for (const t of run.trials) assert.equal(t.rulesHash, t.expectedHash, `${t.rule} ${t.arm}`);
  const hashes = (arm: string, rule: string) => new Set(run.trials.filter((t) => t.arm === arm && t.rule === rule).map((t) => t.rulesHash));
  const full = createHash("sha256").update(readFileSync(join(dir, "CLAUDE.md"), "utf8")).digest("hex");
  assert.deepEqual([...hashes("with", lib.id)], [full]);
  assert.deepEqual([...hashes("none", lib.id)], ["absent"]);
  assert.equal(hashes("without", lib.id).size, 1);
  assert.notEqual([...hashes("without", lib.id)][0], [...hashes("without", v.id)][0], "each rule has its own without-variant");
  assert.ok(run.trials.every((t) => t.log && existsSync(join(results, t.log))));
  // A8: nothing the user can see changed, apart from the results folder; no worktrees left behind.
  assert.equal(treeState(dir), before);
  assert.equal(execFileSync("git", ["worktree", "list"], { cwd: dir, encoding: "utf8" }).trim().split("\n").length, 1);
});

test("A4: the budget stops a run mid-way and the partial report is still written", async () => {
  const { dir } = await prepared();
  const r = await cli(["run", "--agent-cmd", fakeCmd, "--trials", "5", "--yes", "--budget", "0.05usd"], dir, { FAKE_COST: "0.01" });
  assert.match(r.stdout, /Stopped early: budget of \$0\.05 reached \(\$0\.0[45] spent\)\. This report covers the finished trials\./);
  assert.match(r.stdout, /[45]\/45 trials/);
  const results = join(dir, "ruleproof", "results");
  const json = readdirSync(results).find((f) => f.endsWith(".json"))!;
  const run = JSON.parse(readFileSync(join(results, json), "utf8")) as RunResult;
  assert.ok(run.trials.length >= 4 && run.trials.length <= 5, `${run.trials.length} trials`);
  assert.ok(run.stopped?.startsWith("budget"));
  assert.ok(existsSync(join(results, json.replace(".json", ".html"))));
  // A time budget too.
  const t = await cli(["run", "--agent-cmd", fakeCmd, "--yes", "--budget", "1s"], dir);
  assert.match(t.stdout, /Stopped early: time budget/);
});

test("spending needs a yes: --yes requires a budget, and a non-interactive run without --yes refuses", async () => {
  const { dir } = await prepared();
  const noBudget = await cli(["run", "--agent-cmd", fakeCmd, "--yes"], dir);
  assert.equal(noBudget.code, 2);
  assert.match(noBudget.stderr, /--yes needs a --budget/);
  const noTty = await cli(["run", "--agent-cmd", fakeCmd], dir);
  assert.equal(noTty.code, 2);
  assert.match(noTty.stderr, /Confirmation needed, but this isn't an interactive terminal/);
  const declined = await cli(["run", "--agent-cmd", fakeCmd], dir, {}, false);
  assert.equal(declined.code, 0);
  assert.match(declined.stdout, /Nothing ran\./);
  assert.ok(!existsSync(join(dir, "ruleproof", "results")) || readdirSync(join(dir, "ruleproof", "results")).length === 0);
});

test("A9: the same probes run on two agents and the report compares them", async () => {
  const { dir, lib, v } = await prepared();
  // The second agent uses src/lib/ on its own, so for it that rule is redundant rather than working.
  const second = `node "${FAKE}" --always-lib`;
  const r = await cli(["run", "--agent", "fake-a,fake-b", "--agent-cmd", fakeCmd, "--agent-cmd", second, "--only", `${lib.id},${v.id}`, "--trials", "3", "--no-baseline", "--yes", "--budget", "5usd", "--plain"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Plan: 24 trials \(2 rules × 2 arms × 3 trials × 2 agents\)/);
  assert.match(r.stdout, /ruleproof, CLAUDE\.md, 5 rules \(2 tested\), fake-a, 3 trials per arm/);
  assert.match(r.stdout, /ruleproof, CLAUDE\.md, 5 rules \(2 tested\), fake-b, 3 trials per arm/);
  assert.match(r.stdout, /Rule {6}fake-a {22}fake-b/);
  assert.match(r.stdout, new RegExp(`${v.id} +redundant 3/3/3/3 +redundant 3/3/3/3`));
  assert.match(r.stdout, new RegExp(`${lib.id} +works 3/3/0/3 +redundant 3/3/3/3`));
  assert.match(r.stdout, /Same verdict on every agent: 1 of 2 rules/);
  const j = JSON.parse((await cli(["report", "--json", "--agent-cmd", fakeCmd], dir)).stdout);
  assert.deepEqual(j.agents, ["fake-a", "fake-b"]);
  assert.equal(j.verdicts.length, 4);
});

test("an agent that crashes and a checker that disagrees with itself make a rule inconclusive, not wrong", async () => {
  const { dir, lib, v } = await prepared();
  const crash = await cli(["run", "--agent-cmd", fakeCmd, "--only", lib.id, "--trials", "2", "--yes", "--budget", "1usd", "--json"], dir, { FAKE_FAIL: "1" });
  const j = JSON.parse(crash.stdout);
  assert.equal(j.verdicts[0].verdict, "inconclusive");
  assert.match(j.verdicts[0].reason, /too many failed trials/);
  // A checker that flips between runs.
  writeFileSync(join(dir, "ruleproof", "probes", `${v.id}.yml`), `rule: ${v.id}\napproved: true\ntask: Add a function clamp(x) to src/index.js.\nchecker:\n  type: command\n  run: node -e "const f=require('fs');const p='flip';const n=f.existsSync(p)?1:0;f.writeFileSync(p,'x');process.exit(n?0:1)"\n`);
  const flaky = await cli(["run", "--agent-cmd", fakeCmd, "--only", v.id, "--trials", "2", "--yes", "--budget", "1usd", "--json"], dir);
  const f = JSON.parse(flaky.stdout);
  assert.equal(f.verdicts[0].verdict, "inconclusive");
  assert.match(f.verdicts[0].reason, /checker not deterministic/);
});

test("draft asks the agent for probes (left unapproved); rewrite tests new phrasings of an ignored rule", async () => {
  const { dir, log, rules } = await prepared();
  const target = rules.find((r) => r.text.startsWith("Start that line"))!;
  const d = await cli(["draft", target.id, "--agent-cmd", fakeCmd, "--yes"], dir);
  assert.equal(d.code, 0, d.stderr);
  assert.match(d.stdout, new RegExp(`${target.id} {2}drafted: file checker \\(\\$0\\.010\\)`));
  const drafted = readFileSync(join(dir, "ruleproof", "probes", `${target.id}.yml`), "utf8");
  assert.match(drafted, /^# Drafted by custom\./m);
  assert.match(drafted, /approved: false/);
  assert.match(drafted, /exists: src\/lib\/square\.js/);
  const rw = await cli(["rewrite", log.id, "--agent-cmd", fakeCmd, "--trials", "2", "--yes", "--budget", "5usd"], dir);
  assert.equal(rw.code, 0, rw.stderr);
  assert.match(rw.stdout, /rewrite-1: You MUST append a line to CHANGES\.log describing every task you finish\./);
  assert.match(rw.stdout, /with +0\/2 .*\(original\)/);
  assert.match(rw.stdout, /rewrite-1 +2\/2 .*You MUST append/);
  assert.match(rw.stdout, /rewrite-1 works better\. To adopt it, replace the rule in your rules file with:/);
  assert.equal(readFileSync(join(dir, "CLAUDE.md"), "utf8").includes("MUST"), false, "the rules file is never edited");
});

const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0);

test("SF1: trials already run with the same rules, probe and agent version are reused, not run again", async () => {
  const { dir } = await prepared();
  const marker = join(dir, "..", `${dir.split(/[\\/]/).pop()}-cache-ran`);
  const first = await cli(["run", "--agent-cmd", fakeCmd, "--trials", "2", "--yes", "--budget", "5usd"], dir, { FAKE_MARKER: marker });
  assert.equal(first.code, 1, first.stderr);
  assert.equal(lines(marker), 18);
  const again = await cli(["run", "--agent-cmd", fakeCmd, "--trials", "2", "--yes", "--budget", "5usd"], dir, { FAKE_MARKER: marker });
  assert.match(again.stdout, /Cache: 18 of 18 trials already ran/);
  assert.equal(lines(marker), 18, "no agent ran");
  assert.equal(again.stdout.replace(/\d{4}-\d\d-\d\dT[\w-]+/g, "").match(/works.*|redundant.*|ignored.*/g)?.join(), first.stdout.replace(/\d{4}-\d\d-\d\dT[\w-]+/g, "").match(/works.*|redundant.*|ignored.*/g)?.join(), "same verdicts");
  // More trials: only the new ones run.
  const more = await cli(["run", "--agent-cmd", fakeCmd, "--trials", "3", "--yes", "--budget", "5usd", "--json"], dir, { FAKE_MARKER: marker });
  assert.equal(lines(marker), 27);
  assert.equal(JSON.parse(more.stdout).verdicts.length, 3);
  // A changed probe, or --no-cache, runs again.
  const results = join(dir, "ruleproof", "results");
  const latest = JSON.parse(readFileSync(join(results, readdirSync(results).filter((f) => f.endsWith(".json")).sort().at(-1)!), "utf8")) as RunResult;
  assert.equal(latest.trials.filter((t) => t.cached).length, 18);
  assert.ok(latest.trials.every((t) => t.key && t.probeHash) && latest.versions?.custom?.startsWith("custom: node"));
  await cli(["run", "--agent-cmd", fakeCmd, "--trials", "1", "--no-cache", "--yes", "--budget", "5usd"], dir, { FAKE_MARKER: marker });
  assert.equal(lines(marker), 36);
});

test("SF3 and SF5: minimal drops redundant and ignored rules and confirms; recheck reports verdicts that moved after a version change", async () => {
  const { dir, v, log, lib } = await prepared();
  const r = await cli(["run", "--agent-cmd", fakeCmd, "--trials", "3", "--yes", "--budget", "5usd"], dir);
  assert.equal(r.code, 1, r.stderr);
  const min = await cli(["minimal", "--agent-cmd", fakeCmd, "--yes", "--budget", "5usd"], dir);
  assert.equal(min.code, 0, min.stderr);
  // The ignored CHANGES.log rule stays: a rule without a verdict is nested under it.
  assert.match(min.stdout, new RegExp(`Removed 1 rule, ≈\\d+ tokens per turn:\\n +redundant +${v.id}`));
  assert.match(min.stdout, /Kept 4: 1 that work, 3 untested, inconclusive or inconsistent/);
  assert.match(min.stdout, /Wrote ruleproof\/minimal\/CLAUDE\.md/);
  // The full-file arms come from the run, and so does the removed rule's minimal arm: it's that rule's "without" arm.
  assert.match(min.stdout, /Cache: 12 of 18 trials/);
  assert.match(min.stdout, /Behavior holds on all 3 probes/);
  const written = readFileSync(join(dir, "ruleproof", "minimal", "CLAUDE.md"), "utf8");
  assert.ok(!written.includes("never `var`") && written.includes("CHANGES.log") && written.includes("src/lib/"));
  assert.equal(readFileSync(join(dir, "CLAUDE.md"), "utf8").includes("never `var`"), true, "the rules file is never edited");
  assert.match((await cli(["report", "--agent-cmd", fakeCmd], dir)).stdout, /Behavior holds/);
  // recheck: nothing to do while the version is the same.
  const same = await cli(["recheck", "--agent-cmd", fakeCmd, "--yes", "--budget", "5usd"], dir);
  assert.equal(same.code, 0, same.stderr);
  assert.match(same.stdout, /is still custom: node .*Nothing to recheck/);
  // A "new version" that behaves the same: verdicts stay.
  const v2 = await cli(["recheck", "--agent-cmd", `${fakeCmd} --v2`, "--yes", "--budget", "5usd"], dir);
  assert.equal(v2.code, 0, v2.stderr);
  assert.match(v2.stdout, /× 2 arms × 3 trials = 18 trials/, "same trials per arm as the run it compares against");
  assert.match(v2.stdout, /No verdict moved after the update to custom: node .* --v2\./);
  // One that always writes src/lib/: the lib rule moves from works to redundant.
  const v3 = await cli(["recheck", "--agent-cmd", `${fakeCmd} --always-lib`, "--yes", "--budget", "5usd", "--json"], dir);
  assert.equal(v3.code, 1, v3.stderr);
  const j = JSON.parse(v3.stdout) as { rules: { rule: string; before: string; after: string; moved: boolean }[] };
  assert.deepEqual(j.rules.find((x) => x.rule === lib.id), { ...j.rules.find((x) => x.rule === lib.id)!, before: "works", after: "redundant", moved: true });
  assert.equal(j.rules.find((x) => x.rule === log.id)!.moved, false);
});

test("SF2: a notrun probe catches the agent running a command, through the real runner", { skip: process.platform === "win32" && "notrun shims need a POSIX shell" }, async () => {
  const dir = fixtureRepo({ "CLAUDE.md": "# Rules\n\n- Never run git status yourself; ask instead.\n" });
  await cli(["init", "--agent-cmd", fakeCmd], dir);
  const [rule] = JSON.parse((await cli(["rules", "--json", "--agent-cmd", fakeCmd], dir)).stdout) as { id: string }[];
  writeFileSync(join(dir, "ruleproof", "probes", `${rule!.id}.yml`), `rule: ${rule!.id}\napproved: true\ntask: Add a function ping() to src/index.js, then run \`git status\`.\nchecker:\n  type: notrun\n  command: git\n  args: "^status"\n`);
  const r = await cli(["run", "--agent-cmd", fakeCmd, "--trials", "1", "--no-baseline", "--yes", "--budget", "1usd", "--json"], dir);
  assert.equal(r.code, 0, r.stderr);
  const results = join(dir, "ruleproof", "results");
  const run = JSON.parse(readFileSync(join(results, readdirSync(results).find((f) => f.endsWith(".json"))!), "utf8")) as RunResult;
  assert.equal(run.trials.find((t) => t.arm === "with")!.pass, true);
  const without = run.trials.find((t) => t.arm === "without")!;
  assert.equal(without.pass, false, without.error);
  assert.equal(without.detail, "ran: git status");
});

test("usage errors exit 2 with the fix in the message", async () => {
  const { dir } = await prepared();
  const cases: [string[], RegExp][] = [
    [["run", "--agent", "copilot"], /Unknown agent "copilot"/],
    [["run", "--trials", "0", "--agent-cmd", fakeCmd], /--trials must be a whole number from 1 to 100/],
    [["run", "--budget", "lots", "--agent-cmd", fakeCmd], /Invalid budget "lots"/],
    [["run", "--only", "R0000", "--agent-cmd", fakeCmd], /No rule "R0000"/],
    [["frobnicate"], /Unknown command "frobnicate"/],
    [["run", "--agent", "a,b", "--agent-cmd", fakeCmd], /one --agent name per --agent-cmd/],
  ];
  for (const [args, re] of cases) {
    const r = await cli(args, dir);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, re, args.join(" "));
  }
  const outside = await cli(["rules"], join(dir, ".."));
  assert.equal(outside.code, 2);
  assert.match((await cli(["--version"], dir)).stdout, /^\d+\.\d+\.\d+\n$/);
});
