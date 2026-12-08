// Runs every command documented in README.md and docs/guide.md against the fixture repo.
// CI has no agent credentials, so `--agent claude…` is replaced by the scripted agent in
// test/fixtures/fake-agent.mjs (same commands otherwise). The real-agent runs are in docs/phase0.md.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureRepo, PROBES } from "../dist/test/fixtures/repo.js";

const bin = fileURLToPath(new URL("../dist/src/bin.js", import.meta.url));
const fake = fileURLToPath(new URL("../test/fixtures/fake-agent.mjs", import.meta.url));
const dir = fixtureRepo();
const swap = (args) => {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--agent" && /^(claude|codex|gemini)/.test(args[i + 1])) {
      const names = args[++i].split(",");
      out.push("--agent", names.join(","), ...names.flatMap(() => ["--agent-cmd", `node "${fake}"`]));
    } else out.push(args[i]);
  }
  if (!out.includes("--agent-cmd") && !["--version", "--help"].includes(out[0])) out.push("--agent-cmd", `node "${fake}"`);
  return out;
};
let failed = 0;
const run = (shown, args, okCodes = [0]) => {
  const r = spawnSync(process.execPath, [bin, ...swap(args)], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  console.log(`$ ruleproof ${shown}\n${(r.stdout + r.stderr).trim()}\n`);
  if (!okCodes.includes(r.status)) failed++, console.error(`^ exited ${r.status}\n`);
  return r;
};

run("init", ["init"]);
run("rules", ["rules"]);
run("rules --json", ["rules", "--json"]);
const rules = JSON.parse(spawnSync(process.execPath, [bin, "rules", "--json", "--agent-cmd", "x"], { cwd: dir, encoding: "utf8" }).stdout);
const id = (t) => rules.find((r) => r.text.includes(t));
const lib = id("src/lib/");
const v = id("never var");
const log = id("CHANGES.log");
const date = id("today's date");
run(`draft ${date.id} --agent claude:haiku --yes`, ["draft", date.id, "--agent", "claude:haiku", "--yes"]);
// Approve the fixture probes, as a user would after reviewing them.
for (const [r, k] of [[lib, "lib"], [v, "var"], [log, "log"]]) writeFileSync(join(dir, "ruleproof", "probes", `${r.id}.yml`), PROBES[k](r.id, r.text));
run(`run --agent claude:haiku --only ${lib.id} --trials 3 --yes --budget 2usd`, ["run", "--agent", "claude:haiku", "--only", lib.id, "--trials", "3", "--yes", "--budget", "2usd"]);
run("run --trials 3 --no-baseline --yes --budget 5usd,30m", ["run", "--trials", "3", "--no-baseline", "--yes", "--budget", "5usd,30m"], [0, 1]);
run("run --agent claude,codex --trials 2 --yes --budget 5usd --plain", ["run", "--agent", "claude,codex", "--trials", "2", "--yes", "--budget", "5usd", "--plain"], [0, 1]);
run("run --jobs 2 --trials 2 --yes --budget 5usd --quiet", ["run", "--jobs", "2", "--trials", "2", "--yes", "--budget", "5usd", "--quiet"], [0, 1]);
run("report", ["report"], [0, 1]);
run("report --json", ["report", "--json"], [0, 1]);
const first = readdirSync(join(dir, "ruleproof", "results")).filter((f) => f.endsWith(".json")).sort()[0].replace(".json", "");
run(`report ${first}`, ["report", first], [0, 1]);
run(`rewrite ${log.id} --count 3 --trials 2 --yes --budget 2usd`, ["rewrite", log.id, "--count", "3", "--trials", "2", "--yes", "--budget", "2usd"]);
run('run --agent-cmd "my-agent --headless" --rules-name AGENTS.md (shown with the scripted agent)', ["run", "--rules-name", "CLAUDE.md", "--only", v.id, "--trials", "2", "--yes", "--budget", "1usd"], [0, 1]);
run("minimal --yes --budget 2usd", ["minimal", "--yes", "--budget", "2usd"], [0, 1]);
run("recheck --yes --budget 2usd", ["recheck", "--yes", "--budget", "2usd"]);
run("--version", ["--version"]);
if (!readFileSync(join(dir, "CLAUDE.md"), "utf8").includes("never `var`")) failed++, console.error("the rules file changed!");
if (failed) {
  console.error(`${failed} example(s) failed`);
  process.exit(1);
}
console.log("all examples ran");
