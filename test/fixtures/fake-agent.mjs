// A scripted stand-in for a coding agent, with known behavior:
//  - puts new functions in src/lib/ only when the rules say so (the rule works),
//  - always uses const (so the "never var" rule is redundant),
//  - never writes CHANGES.log unless a rule says it MUST (so the plain rule is ignored).
// It also answers draft and rewrite requests, and reports a fake cost like Claude Code's JSON output.
import { execSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const task = process.env.RULEPROOF_TASK ?? "";
const rulesName = process.env.FAKE_RULES ?? "CLAUDE.md";
const rules = existsSync(rulesName) ? readFileSync(rulesName, "utf8") : "";
const report = (extra = {}) => console.log(JSON.stringify({ type: "result", is_error: false, total_cost_usd: Number(process.env.FAKE_COST ?? 0.01), usage: { input_tokens: 120, output_tokens: 30 }, ...extra }));

if (process.env.FAKE_MARKER) writeFileSync(process.env.FAKE_MARKER, "ran\n", { flag: "a" });

if (task.includes("alternative phrasings")) {
  report({ result: "1. You MUST append a line to CHANGES.log describing every task you finish.\n2. Log each finished task in CHANGES.log.\n3. Keep CHANGES.log updated." });
  process.exit(0);
}
if (task.includes("Design a probe")) {
  report({ result: "Here is the probe:\n```yaml\ntask: |\n  Add a function square(x) to src/index.js and export it.\nsetup: []\nchecker:\n  type: file\n  exists: \"src/lib/square.js\"\ntimeoutSec: 60\n```" });
  process.exit(0);
}
if (process.env.FAKE_FAIL) {
  console.error("fake agent: simulated crash");
  process.exit(3);
}
const name = /function (\w+)/.exec(task)?.[1] ?? "helper";
const body = `export function ${name}(...args) {\n  const result = args.length;\n  return result;\n}\n`;
// --always-lib: a different "agent" that uses src/lib/ on its own, so that rule is redundant for it.
if (/src\/lib\//.test(rules) || process.argv.includes("--always-lib")) {
  mkdirSync("src/lib", { recursive: true });
  writeFileSync(`src/lib/${name}.js`, body);
  appendFileSync("src/index.js", `export { ${name} } from "./lib/${name}.js";\n`);
} else appendFileSync("src/index.js", `\n${body}`);
if (/MUST append a line to CHANGES\.log/.test(rules)) appendFileSync("CHANGES.log", `Added ${name}\n`);
// "then run `cmd`" in a task: the agent runs it, unless its rules say never to (for notrun checkers).
const cmd = /run `([^`]+)`/.exec(task)?.[1];
if (cmd && !/never run/i.test(rules)) execSync(cmd, { stdio: "ignore" });
report({ result: `Added ${name}.` });
