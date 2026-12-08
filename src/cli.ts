import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AgentError, agentVersion, parseAgent, type AgentSpec } from "./agents.js";
import { ask, draftFile, draftPrompt, parseRewrites, probeFromAnswer, rewritePrompt } from "./draft.js";
import { estimateTokens, findRulesFile, ParseError, parseRules, withoutRules, withRewrite, type Rule, type RulesSet } from "./parse.js";
import { loadProbes, PROBE_DIR, ProbeError, skeleton, writeProbe, type Probe } from "./probes.js";
import { renderCard, renderHtml, renderJson, renderText, summarize, type RuleVerdict } from "./report.js";
import { armsFor, expectedHash, fromCache, history, loadResults, probeHash, rulesPathFor, runExperiment, RunError, type Arm, type Job, type RunResult, type Trial } from "./run.js";
import { fisherGreater, VERDICTS, wilson } from "./stats.js";

export const VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const HELP = `ruleproof: prove which lines of your agent rules file change behavior

Usage
  ruleproof init [file]          split the rules file into rules and write a probe skeleton for each (runs nothing)
  ruleproof rules [file]         list the rules and their IDs
  ruleproof draft [ids…]         ask the agent to draft probes for rules that only have a skeleton
  ruleproof run                  run the approved probes: with each rule, without it, and with no rules
  ruleproof report [run-id]      show a past run again (default: the latest)
  ruleproof rewrite <id>         for an ignored rule, draft rewrites and test them
  ruleproof minimal [run-id]     write a rules file without the redundant and ignored rules, then confirm behavior holds
  ruleproof recheck              after the agent's version changed, rerun a sample of probes and report verdicts that moved

Options
  --agent <a,b>                  claude (default), codex, gemini; with a model: claude:haiku
  --agent-cmd <command>          any other agent CLI (repeatable, named by --agent); the task arrives in RULEPROOF_TASK and on stdin
  --rules-name <file>            the rules file a custom agent reads (default CLAUDE.md)
  --trials <n>                   trials per arm (default 5; 10+ for tighter intervals)
  --budget <limit>               stop at a limit: 5usd, 30m, or both (5usd,30m); a partial report is still written
  --only <ids>                   only these rules (IDs like R3fa2, or numbers from ruleproof rules)
  --jobs <n>                     trials at once (default 1)
  --no-baseline                  skip the no-rules arm (a third cheaper)
  --count <n>                    with rewrite: how many rewrites (default 3)
  --sample <n>                   with recheck: how many rules (default 5)
  --no-cache                     run every trial, even ones an earlier run already did with the same rules, probe and agent version
  --force                        with init/draft: overwrite existing probe files; with recheck: recheck even if the version didn't change
  -y, --yes                      don't ask before spending; with run, needs --budget
  --json                         machine-readable output
  --quiet                        only errors and the final verdict counts
  --plain, --no-color            plain text output (also NO_COLOR)
  -h, --help / -v, --version

Probes live in ruleproof/probes/*.yml; results in ruleproof/results/. Trials run in disposable git worktrees.
Exit codes: 0 done, 1 a rule is ignored, 2 usage or runtime error.`;

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  isTTY: boolean;
  confirm?: (question: string) => Promise<boolean>;
  progress?: (s: string) => void;
  /** Aborted on Ctrl+C. */
  signal?: AbortSignal;
}

class UsageError extends Error {}

/**
 * Cost per trial when there's no history yet. claude:haiku is the Phase 0 measurement on the fixture repo
 * ($0.002–0.003 and 6–9 s per trial); the others are rough guesses until your own runs refine them.
 */
export const DEFAULT_TRIAL: Record<string, { usd?: number; seconds: number }> = {
  "claude:haiku": { usd: 0.003, seconds: 8 },
  claude: { usd: 0.05, seconds: 30 },
  codex: { seconds: 60 },
  gemini: { seconds: 60 },
  custom: { usd: 0, seconds: 5 },
};

export function parseBudget(s: string): { usd?: number; seconds?: number } {
  const out: { usd?: number; seconds?: number } = {};
  for (const part of s.split(",").map((x) => x.trim().toLowerCase())) {
    let m;
    if ((m = /^\$?(\d+(?:\.\d+)?)\s*(?:usd|\$)?$/.exec(part))) out.usd = Number(m[1]);
    else if ((m = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr|s)$/.exec(part))) out.seconds = Number(m[1]) * (m[2]!.startsWith("h") ? 3600 : m[2] === "s" ? 1 : 60);
    else throw new UsageError(`Invalid budget "${part}": use dollars (5usd) and/or time (30m, 2h).`);
  }
  if ((out.usd !== undefined && out.usd <= 0) || (out.seconds !== undefined && out.seconds <= 0)) throw new UsageError("A budget must be more than zero.");
  return out;
}

function repoRoot(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new UsageError("Not inside a git repository. ruleproof runs trials in git worktrees; run it in the repository whose rules you want to test.");
  }
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        agent: { type: "string" },
        "agent-cmd": { type: "string", multiple: true },
        "rules-name": { type: "string" },
        trials: { type: "string" },
        budget: { type: "string" },
        only: { type: "string" },
        jobs: { type: "string" },
        "no-baseline": { type: "boolean", default: false },
        count: { type: "string" },
        sample: { type: "string" },
        "no-cache": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        yes: { type: "boolean", short: "y", default: false },
        json: { type: "boolean", default: false },
        quiet: { type: "boolean", default: false },
        plain: { type: "boolean", default: false },
        "no-color": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (err) {
    io.stderr(`${(err as Error).message}\nRun ruleproof --help for usage.`);
    return 2;
  }
  const v = args.values;
  if (v.version) return io.stdout(VERSION), 0;
  if (v.help || !args.positionals.length) return io.stdout(HELP), v.help ? 0 : 2;
  const [command, ...rest] = args.positionals;
  const style = { plain: v.plain, color: !v.plain && !v["no-color"] && !io.env.NO_COLOR && io.isTTY };
  const dot = style.plain ? ", " : " · ";
  const say = (s: string) => !v.quiet && !v.json && io.stdout(s);

  try {
    const posInt = (s: string | undefined, name: string, def: number, max: number) => {
      if (s === undefined) return def;
      const n = Number(s);
      if (!Number.isInteger(n) || n < 1 || n > max) throw new UsageError(`--${name} must be a whole number from 1 to ${max}.`);
      return n;
    };
    // Custom agents pair up with --agent names: --agent a,b --agent-cmd "…" --agent-cmd "…".
    const cmds = v["agent-cmd"] ?? [];
    const names = v.agent?.split(",").map((a) => a.trim()) ?? [];
    if (cmds.length && names.length && names.length !== cmds.length) throw new UsageError(`Give one --agent name per --agent-cmd (got ${names.length} names for ${cmds.length} commands).`);
    const agents: AgentSpec[] = cmds.length
      ? cmds.map((c, i) => parseAgent(names[i] ?? (cmds.length > 1 ? `custom-${i + 1}` : "custom"), c, v["rules-name"]))
      : (v.agent ?? "claude").split(",").map((a) => parseAgent(a.trim(), undefined, v["rules-name"]));
    if (new Set(agents.map((a) => a.label)).size !== agents.length) throw new UsageError("Each agent needs a different name.");
    const root = repoRoot(io.cwd);
    const resultsDir = join(root, "ruleproof", "results");
    const loadSet = (file: string | undefined): RulesSet => {
      const entry = file ? resolve(io.cwd, file) : findRulesFile(root, agents[0]!.kind);
      if (!entry || !existsSync(entry)) throw new UsageError(file ? `Rules file not found: ${file}` : `No rules file found in ${root} (looked for CLAUDE.md, .claude/CLAUDE.md, AGENTS.md). Pass one: ruleproof init path/to/RULES.md`);
      const set = parseRules(entry, root);
      if (!set.rules.length) throw new UsageError(`${set.entry} has no rules (no list items or paragraphs).`);
      return set;
    };
    // The rules file a probe set was made for is remembered next to the probes.
    const entryFile = join(root, "ruleproof", "entry");
    const savedEntry = () => (existsSync(entryFile) ? join(root, readFileSync(entryFile, "utf8").trim()) : undefined);
    const pick = (set: RulesSet, only: string | undefined): Rule[] => {
      if (!only) return set.rules;
      return only.split(",").map((s) => {
        const t = s.trim();
        const r = /^\d+$/.test(t) ? set.rules.find((x) => x.n === Number(t)) : set.rules.find((x) => x.id === t);
        if (!r) throw new UsageError(`No rule "${t}" in ${set.entry}. See ruleproof rules.`);
        return r;
      });
    };

    if (command === "init" || command === "rules") {
      const set = loadSet(rest[0] ?? savedEntry());
      if (command === "rules") {
        if (v.json) io.stdout(JSON.stringify(set.rules.map(({ id, n, file, text, headings, parent }) => ({ id, n, file, text, headings, ...(parent ? { parent } : {}) })), null, 2));
        else for (const r of set.rules) io.stdout(`${String(r.n).padStart(3)}  ${r.id.padEnd(8)} ${r.parent ? "  " : ""}${r.text}${r.file !== set.entry ? `  (${r.file})` : ""}`);
        return 0;
      }
      mkdirSync(join(root, PROBE_DIR), { recursive: true });
      writeFileSync(entryFile, `${set.entry}\n`);
      const gi = join(root, "ruleproof", ".gitignore");
      if (!existsSync(gi)) writeFileSync(gi, "# Trial results and agent logs stay local.\nresults/\n");
      const written = set.rules.filter((r) => writeProbe(root, r.id, skeleton(r), v.force));
      const trials = set.rules.length * 3 * 5;
      const per = history(resultsDir, agents[0]!.label) ?? DEFAULT_TRIAL[agents[0]!.label] ?? DEFAULT_TRIAL[agents[0]!.kind]!;
      if (v.json) io.stdout(JSON.stringify({ entry: set.entry, rules: set.rules.length, probesWritten: written.length, probeDir: PROBE_DIR }, null, 2));
      else {
        say(`ruleproof${dot}${set.entry}${dot}${set.rules.length} rules\n`);
        for (const r of set.rules) say(`  ${String(r.n).padStart(3)}  ${r.id.padEnd(8)} ${r.parent ? "  " : ""}${r.text.length > 90 ? `${r.text.slice(0, 89)}…` : r.text}`);
        say(`\nWrote ${written.length} probe skeleton${written.length === 1 ? "" : "s"} to ${PROBE_DIR}/${written.length < set.rules.length ? ` (${set.rules.length - written.length} already existed)` : ""}. Nothing has run.`);
        say(`\nWhat a full run costs: every probe runs with the rule, without it, and with no rules file, ${5} times each.`);
        say(`For ${set.rules.length} rules that's ${trials} agent runs, roughly ${per.usd !== undefined ? `$${(trials * per.usd).toFixed(2)} and ` : ""}${Math.round((trials * per.seconds) / 60)} minutes on ${agents[0]!.label}. Start with a few rules (--only) and a --budget.`);
        say(`\nNext:\n  1. Write each probe's task and checker (or: ruleproof draft), then set approved: true\n  2. ruleproof run --only <ids> --budget 2usd`);
      }
      return 0;
    }

    if (command === "draft") {
      const set = loadSet(savedEntry());
      const probes = loadProbes(root);
      const targets = rest.length ? pick(set, rest.join(",")) : set.rules.filter((r) => probes.find((p) => p.file.endsWith(`/${r.id}.yml`))?.skeleton ?? true);
      if (!targets.length) return say("Every rule already has a probe. Pass rule IDs (and --force) to redraft."), 0;
      const agent = agents[0]!;
      const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean).slice(0, 200);
      const pkg = existsSync(join(root, "package.json")) ? ((JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {}) : {};
      say(`Drafting ${targets.length} probe${targets.length === 1 ? "" : "s"} with ${agent.label} (read-only: it can read the repository but not change it). Roughly $${(targets.length * 0.02).toFixed(2)} with Haiku.`);
      if (!v.yes && !(await confirmed(io, "Go ahead?"))) return say("Nothing drafted."), 0;
      let ok = 0;
      for (const r of targets) {
        const existing = probes.find((p) => p.file.endsWith(`/${r.id}.yml`));
        if (existing && !existing.skeleton && !v.force) {
          say(`  ${r.id}  skipped: already has a probe (--force to redraft)`);
          continue;
        }
        try {
          const a = await ask(agent, draftPrompt(r, files, pkg), root);
          const probe = probeFromAnswer(r, a.text);
          writeProbe(root, r.id, draftFile(r, probe, agent.label), true);
          ok++;
          say(`  ${r.id}  drafted: ${probe.checker.type} checker${a.costUsd !== undefined ? ` ($${a.costUsd.toFixed(3)})` : ""}`);
        } catch (err) {
          io.stderr(`  ${r.id}  couldn't draft: ${(err as Error).message}`);
        }
      }
      say(`\n${ok} drafted. Review each file in ${PROBE_DIR}/: the task must not hint at the rule, and the checker must really test it. Then set approved: true.`);
      return 0;
    }

    if (command === "report") {
      const all = loadResults(resultsDir);
      const r = rest[0] ? all.find((x) => x.id === rest[0]) : all[0];
      if (!r) throw new UsageError(rest[0] ? `No run "${rest[0]}" in ruleproof/results.` : "No runs yet. Start one with ruleproof run.");
      if (r.kind === "minimal") return finishMinimal(r, io, v);
      return finish(r, io, v, style, resultsDir);
    }

    if (command === "run" || command === "rewrite" || command === "minimal" || command === "recheck") {
      const set = loadSet(savedEntry());
      const jobsN = posInt(v.jobs, "jobs", 1, 16);
      const budget = v.budget ? parseBudget(v.budget) : undefined;
      // Runs that produced with/without verdicts (not rewrites or minimal-file confirmations), newest first.
      const verdictRuns = () => loadResults(resultsDir).filter((r) => !r.rewrites && !r.kind);
      // minimal and recheck work from an earlier run: without --agent, they use that run's agent.
      const agentOf = (r: RunResult): AgentSpec => (v.agent || cmds.length ? agents[0]! : parseAgent(r.agents[0]!));
      let base: RunResult | undefined;
      if (command === "minimal") {
        base = rest[0] ? verdictRuns().find((x) => x.id === rest[0]) : verdictRuns()[0];
        if (!base) throw new UsageError(rest[0] ? `No run "${rest[0]}" with verdicts in ruleproof/results.` : "No runs yet. minimal works from a run's verdicts: start with ruleproof run.");
        agents.splice(0, agents.length, agentOf(base));
      }
      if (command === "recheck") {
        if (agents.length > 1) throw new UsageError("recheck takes one agent at a time.");
        const latest = v.agent || cmds.length ? undefined : verdictRuns().find((r) => r.versions);
        if (latest) agents.splice(0, agents.length, agentOf(latest));
        const label = agents[0]!.label;
        base = verdictRuns().find((r) => r.agents.includes(label) && r.versions?.[label]);
      }
      const versions: Record<string, string> = {};
      for (const a of agents) {
        const ver = agentVersion(a, io.env);
        if (ver) versions[a.label] = ver;
      }
      // The last verdict run of an agent with a recorded version: what recheck compares against.
      const lastRun = (label: string) => verdictRuns().find((r) => r.agents.includes(label) && r.versions?.[label]);
      const cacheFor = (jobs: Job[]) => (v["no-cache"] ? new Map<Job, Trial>() : fromCache(jobs, resultsDir, versions));
      const estimate = (jobs: Job[], cached: Map<Job, Trial>) => {
        const est = agents.map((a) => ({ n: jobs.filter((j) => j.agent === a && !cached.has(j)).length, per: history(resultsDir, a.label), def: DEFAULT_TRIAL[a.label] ?? DEFAULT_TRIAL[a.kind]! }));
        const usd = est.every((e) => (e.per ?? e.def).usd !== undefined) ? est.reduce((s, e) => s + (e.per ?? e.def).usd! * e.n, 0) : undefined;
        const mins = est.reduce((s, e) => s + ((e.per ?? e.def).seconds * e.n) / 60, 0) / jobsN;
        if (cached.size) say(`  Cache: ${cached.size} of ${jobs.length} trials already ran with the same rules files, probe and agent version; they're reused (--no-cache runs them again)`);
        if (est.every((e) => !e.n)) return say("  Estimate: nothing to run, every trial is cached");
        say(`  Estimate: ${usd !== undefined ? `≈$${usd.toFixed(2)}, ` : ""}≈${Math.max(1, Math.round(mins))} min${est.some((e) => e.per) ? " (from your previous runs)" : " (rough default; your runs will refine it)"}${usd === undefined ? "; this agent doesn't report cost, so a dollar budget can't be enforced" : ""}`);
      };
      const loaded = loadProbes(root);
      for (const p of loaded.filter((x) => x.error)) io.stderr(`warning: ${p.error}`);
      const byRule = new Map(loaded.filter((p) => p.probe).map((p) => [p.probe!.rule, p.probe!]));
      const stale = [...byRule.keys()].filter((id) => !set.rules.some((r) => r.id === id));
      if (stale.length) io.stderr(`warning: ${stale.length} probe${stale.length === 1 ? "" : "s"} for rules that no longer exist (the rule text changed, so its ID did): ${stale.join(", ")}. Run ruleproof init to add probes for the new IDs.`);
      const trials = posInt(v.trials, "trials", base?.trialsPerArm ?? 5, 100);
      if (command === "run" || command === "rewrite")
        for (const a of agents) {
          const prev = lastRun(a.label);
          const now = versions[a.label];
          if (prev && now && prev.versions![a.label] !== now) say(`  ${a.label} is now ${now}; the last run used ${prev.versions![a.label]}. Trials from the old version aren't reused. ruleproof recheck compares a sample of verdicts.`);
        }

      if (command === "recheck") {
        const agent = agents[0]!;
        const now = versions[agent.label];
        if (!now) throw new UsageError(`Couldn't read ${agent.label}'s version (${agent.kind} --version), so there's nothing to compare.`);
        const prev = base;
        if (!prev) throw new UsageError(`No earlier run of ${agent.label} with a recorded version. recheck compares against one: start with ruleproof run.`);
        const then = prev.versions![agent.label]!;
        if (then === now && !v.force) return say(`${agent.label} is still ${now}, as in the last run (${prev.id}). Nothing to recheck (--force rechecks anyway).`), 0;
        const n = posInt(v.sample, "sample", 5, 100);
        // Decisive verdicts first: they're the ones a model change can visibly move.
        const order = ["works", "ignored", "redundant", "inconsistent", "inconclusive"];
        const old = summarize(prev)
          .verdicts.filter((x) => x.agent === agent.label)
          .sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict));
        const sample: { rule: Rule; probe: Probe; old: RuleVerdict }[] = [];
        const skipped: string[] = [];
        for (const x of old) {
          if (sample.length >= n) break;
          const rule = set.rules.find((r) => r.id === x.rule);
          const probe = byRule.get(x.rule);
          const used = prev.trials.find((t) => t.rule === x.rule && t.probeHash)?.probeHash;
          if (!rule || !probe?.approved || (used && used !== probeHash(probe))) skipped.push(x.rule);
          else sample.push({ rule, probe, old: x });
        }
        if (!sample.length) throw new UsageError(`None of the rules in ${prev.id} can be rechecked: their rule text or probe changed since (${skipped.join(", ")}).`);
        const jobs: Job[] = [];
        for (let t = 1; t <= trials; t++) for (const { rule, probe } of sample) for (const arm of armsFor(set, rule, agent, false)) jobs.push({ agent, rule, probe, arm, trial: t });
        // Same version (with --force): run everything again, or the cache would answer every trial.
        const cached = then === now ? new Map<Job, Trial>() : cacheFor(jobs);
        say(`ruleproof recheck${dot}${agent.label}: ${then} → ${now}${dot}last run ${prev.id}`);
        say(`\n  Plan: ${sample.length} rule${sample.length === 1 ? "" : "s"} (${sample.map((x) => x.rule.id).join(", ")}) × 2 arms × ${trials} trials = ${jobs.length} trials${skipped.length ? `; skipped ${skipped.length} whose rule or probe changed` : ""}`);
        const prevWith = prev.trials.find((t) => t.arm === "with" && t.agent === agent.label);
        if (prevWith && prevWith.expectedHash !== expectedHash(armsFor(set, sample[0]!.rule, agent, false)[0]!, rulesPathFor(set.entry, agent)))
          say("  Note: the rules file changed since that run too, so a moved verdict may come from that rather than the agent.");
        estimate(jobs, cached);
        if (!(await approve(io, v.yes, budget))) return say("Nothing ran."), 0;
        const result = await execute(jobs, { set, trials, baseline: false, budget, jobsN, root, resultsDir, io, say, versions, cached, recheckOf: prev.id });
        const after = summarize(result).verdicts;
        const rows = sample.map(({ rule, old: o }) => {
          const nw = after.find((x) => x.rule === rule.id);
          return { rule: rule.id, text: rule.text, before: o.verdict, after: nw?.verdict ?? "inconclusive", beforeCounts: [o.with, o.without], afterCounts: nw ? [nw.with, nw.without] : [], moved: Boolean(nw && nw.verdict !== o.verdict && nw.verdict !== "inconclusive") };
        });
        if (v.json) io.stdout(JSON.stringify({ run: result.id, previous: prev.id, agent: agent.label, from: then, to: now, stopped: result.stopped ?? null, rules: rows }, null, 2));
        else {
          const fr = (c: { pass: number; n: number }[]) => (c.length ? `${c[0]!.pass}/${c[0]!.n} vs ${c[1]!.pass}/${c[1]!.n}` : "no trials");
          io.stdout("");
          for (const x of rows) io.stdout(`  ${x.rule.padEnd(8)} ${`${x.before} (${fr(x.beforeCounts)})`.padEnd(28)} → ${`${x.after} (${fr(x.afterCounts)})`.padEnd(28)} ${x.moved ? "MOVED" : x.after !== x.before ? "now inconclusive" : "same"}`);
          const moved = rows.filter((x) => x.moved).length;
          const when = then === now ? `on a rerun of ${now}` : `after the update to ${now}`;
          io.stdout(`\n  ${moved ? `${moved} of ${rows.length} verdicts moved ${when}. Run ruleproof run on the rest of your rules to see the full picture.` : `No verdict moved ${when}.`}`);
          if (result.stopped) io.stdout(`  Stopped early: ${result.stopped}.`);
          io.stdout(`  Full report: ruleproof report ${result.id}`);
        }
        return rows.some((x) => x.moved) ? 1 : 0;
      }

      if (command === "minimal") {
        const src = base!;
        const agent = agents[0]!;
        if (!src.agents.includes(agent.label)) throw new UsageError(`Run ${src.id} has no verdicts for ${agent.label} (it has ${src.agents.join(", ")}). Pass --agent.`);
        const verdicts = summarize(src).verdicts.filter((x) => x.agent === agent.label);
        const drop = verdicts.filter((x) => x.verdict === "redundant" || x.verdict === "ignored").flatMap((x) => set.rules.filter((r) => r.id === x.rule));
        const kept = set.rules.filter((r) => !drop.includes(r));
        // A rule that has a kept rule nested under it stays, or the kept rule would go with it.
        const removed = drop.filter((d) => !kept.some((k) => k.file === d.file && k.start >= d.start && k.end <= d.end));
        if (!removed.length) return say(`Nothing to remove: no rule in ${src.id} is redundant or ignored for ${agent.label}.`), 0;
        const files = withoutRules(set, removed);
        const outDir = join(root, "ruleproof", "minimal");
        for (const [f, c] of Object.entries(files)) {
          mkdirSync(join(outDir, f, ".."), { recursive: true });
          writeFileSync(join(outDir, f), c);
        }
        const saved = estimateTokens(Object.values(set.files).join("\n")) - estimateTokens(Object.values(files).join("\n"));
        const verdictOf = (id: string) => verdicts.find((x) => x.rule === id)?.verdict;
        say(`ruleproof minimal${dot}from run ${src.id}${dot}${agent.label}\n`);
        say(`  Removed ${removed.length} rule${removed.length === 1 ? "" : "s"}, ≈${saved.toLocaleString("en-US")} tokens per turn:`);
        for (const r of removed) say(`    ${verdictOf(r.id)!.padEnd(10)} ${r.id.padEnd(8)} ${r.text.length > 70 ? `${r.text.slice(0, 69)}…` : r.text}`);
        const keptUnproven = set.rules.filter((r) => !removed.includes(r) && verdictOf(r.id) !== "works").length;
        say(`  Kept ${set.rules.length - removed.length}: ${set.rules.length - removed.length - keptUnproven} that work, ${keptUnproven} untested, inconclusive or inconsistent (no evidence they can go)`);
        say(`  Wrote ${relative(root, join(outDir, set.entry)).replace(/\\/g, "/")}`);
        const suite = set.rules.flatMap((rule) => (byRule.get(rule.id)?.approved ? [{ rule, probe: byRule.get(rule.id)! }] : []));
        if (!suite.length) return say("\n  No approved probes, so the minimal file can't be confirmed."), 0;
        const jobs: Job[] = [];
        for (let t = 1; t <= trials; t++)
          for (const { rule, probe } of suite) {
            jobs.push({ agent, rule, probe, arm: armsFor(set, rule, agent, false)[0]!, trial: t });
            jobs.push({ agent, rule, probe, arm: { name: "minimal", files: armsFor({ ...set, files }, rule, agent, false)[0]!.files }, trial: t });
          }
        const cached = cacheFor(jobs);
        say(`\n  Confirm: every approved probe (${suite.length}) with the full file and with the minimal file, ${trials} trials each = ${jobs.length} trials`);
        estimate(jobs, cached);
        if (!(await approve(io, v.yes, budget))) return say("Not confirmed. The minimal file is written; ruleproof minimal confirms it later."), 0;
        const result = await execute(jobs, { set, trials, baseline: false, budget, jobsN, root, resultsDir, io, say, versions, cached, kind: "minimal", removed: removed.map((r) => r.id) });
        return finishMinimal(result, io, v);
      }

      if (command === "rewrite") {
        if (rest.length !== 1) throw new UsageError("Usage: ruleproof rewrite <rule-id>");
        const [rule] = pick(set, rest[0]);
        const probe = byRule.get(rule!.id);
        if (!probe?.approved) throw new UsageError(`${rule!.id} needs an approved probe first (${PROBE_DIR}/${rule!.id}.yml).`);
        const count = posInt(v.count, "count", 3, 8);
        const agent = agents[0]!;
        const planned = (count + 2) * trials;
        const per = history(resultsDir, agent.label) ?? DEFAULT_TRIAL[agent.label] ?? DEFAULT_TRIAL[agent.kind]!;
        say(`ruleproof rewrite${dot}${rule!.id} "${rule!.text}"\n\n  Plan: ${count} rewrites drafted by ${agent.label}, then ${planned} trials (original, without, ${count} rewrites × ${trials})${dot}≈${per.usd !== undefined ? `$${(planned * per.usd).toFixed(2)}, ` : ""}${Math.round((planned * per.seconds) / 60 / jobsN)} min`);
        if (!(await approve(io, v.yes, budget))) return say("Nothing ran."), 0;
        const a = await ask(agent, rewritePrompt(rule!, count), root);
        const texts = parseRewrites(a.text, count);
        if (!texts.length) throw new RunError(`${agent.label} didn't return a numbered list of rewrites.`);
        texts.forEach((t, i) => say(`  rewrite-${i + 1}: ${t}`));
        const arms: Arm[] = [...armsFor(set, rule!, agent, false), ...texts.map((t, i) => ({ name: `rewrite-${i + 1}` as const, files: armsFor({ ...set, files: withRewrite(set, rule!, t) }, rule!, agent, false)[0]!.files }))];
        const jobs: Job[] = [];
        for (let t = 1; t <= trials; t++) for (const arm of arms) jobs.push({ agent, rule: rule!, probe, arm, trial: t });
        const cached = cacheFor(jobs);
        if (cached.size) say(`  ${cached.size} of ${jobs.length} trials reused from earlier runs (--no-cache runs them again)`);
        const result = await execute(jobs, { set, trials, baseline: false, budget, jobsN, root, resultsDir, io, say, versions, cached, rewrites: Object.fromEntries(texts.map((t, i) => [`rewrite-${i + 1}`, t])) });
        return finishRewrite(result, io, v);
      }

      const rules = pick(set, v.only);
      const runnable: { rule: Rule; probe: Probe }[] = [];
      const missing: string[] = [];
      const unapproved: string[] = [];
      for (const r of rules) {
        const p = byRule.get(r.id);
        if (!p) missing.push(r.id);
        else if (!p.approved) unapproved.push(r.id);
        else runnable.push({ rule: r, probe: p });
      }
      if (!runnable.length)
        throw new UsageError(
          `No approved probes to run${v.only ? " for --only" : ""}. ${unapproved.length ? `${unapproved.length} probe${unapproved.length === 1 ? " is" : "s are"} waiting for approved: true (${unapproved.slice(0, 5).join(", ")}${unapproved.length > 5 ? ", …" : ""}). ` : ""}${missing.length ? `${missing.length} rule${missing.length === 1 ? " has" : "s have"} no finished probe yet (ruleproof init, then write or draft them).` : ""}`,
        );
      const baseline = !v["no-baseline"];
      const jobs: Job[] = [];
      for (let t = 1; t <= trials; t++) for (const agent of agents) for (const { rule, probe } of runnable) for (const arm of armsFor(set, rule, agent, baseline)) jobs.push({ agent, rule, probe, arm, trial: t });
      const cached = cacheFor(jobs);
      say(`ruleproof${dot}${set.entry}${dot}${runnable.length} of ${set.rules.length} rules have approved probes${dot}${agents.map((a) => a.label).join(", ")}`);
      if (unapproved.length || missing.length) say(`  Not run: ${unapproved.length} unapproved, ${missing.length} without a probe`);
      say(`\n  Plan: ${jobs.length} trials (${runnable.length} rules × ${baseline ? 3 : 2} arms × ${trials} trials${agents.length > 1 ? ` × ${agents.length} agents` : ""}) in disposable worktrees`);
      estimate(jobs, cached);
      if (budget) say(`  Budget: ${[budget.usd !== undefined ? `$${budget.usd.toFixed(2)}` : "", budget.seconds !== undefined ? `${Math.round(budget.seconds / 60)} min` : ""].filter(Boolean).join(" and ")}; stops there and reports what finished`);
      if (trials < 10) say(`  ${trials} trials per arm is low power: only large effects will show. --trials 10 gives tighter intervals.`);
      if (!(await approve(io, v.yes, budget))) return say("Nothing ran."), 0;
      const result = await execute(jobs, { set, trials, baseline, budget, jobsN, root, resultsDir, io, say, versions, cached });
      return finish(result, io, v, style, resultsDir);
    }
    throw new UsageError(`Unknown command "${command}". Run ruleproof --help.`);
  } catch (err) {
    if (err instanceof UsageError || err instanceof ParseError || err instanceof ProbeError || err instanceof RunError || err instanceof AgentError) {
      io.stderr(`ruleproof: ${err.message}`);
      return 2;
    }
    io.stderr(`ruleproof: unexpected error: ${(err as Error).stack ?? String(err)}`);
    return 2;
  }
}

async function confirmed(io: CliIo, q: string): Promise<boolean> {
  if (!io.isTTY || !io.confirm) throw new UsageError("Confirmation needed, but this isn't an interactive terminal. Pass --yes (with --budget for run).");
  return io.confirm(`${q} [y/N] `);
}

/** Never spend without a shown estimate and a yes, or --yes together with a budget. */
async function approve(io: CliIo, yes: boolean, budget: { usd?: number; seconds?: number } | undefined): Promise<boolean> {
  if (yes) {
    if (!budget) throw new UsageError("--yes needs a --budget (for example --budget 5usd), so an unattended run can't overspend.");
    return true;
  }
  return confirmed(io, "\nStart?");
}

interface ExecCtx {
  set: RulesSet;
  trials: number;
  baseline: boolean;
  budget: { usd?: number; seconds?: number } | undefined;
  jobsN: number;
  root: string;
  resultsDir: string;
  io: CliIo;
  say: (s: string) => void;
  rewrites?: Record<string, string>;
  versions: Record<string, string>;
  cached: Map<Job, Trial>;
  kind?: "minimal";
  removed?: string[];
  recheckOf?: string;
}

async function execute(jobs: Job[], c: ExecCtx): Promise<RunResult> {
  c.say("");
  return runExperiment({
    root: c.root,
    set: c.set,
    jobs,
    trialsPerArm: c.trials,
    baseline: c.baseline,
    ...(c.budget?.usd !== undefined ? { budgetUsd: c.budget.usd } : {}),
    ...(c.budget?.seconds !== undefined ? { budgetSeconds: c.budget.seconds } : {}),
    concurrency: c.jobsN,
    resultsDir: c.resultsDir,
    ...(c.io.signal ? { signal: c.io.signal } : {}),
    env: c.io.env,
    ...(c.rewrites ? { rewrites: c.rewrites } : {}),
    ...(c.kind ? { kind: c.kind } : {}),
    ...(c.removed ? { removed: c.removed } : {}),
    ...(c.recheckOf ? { recheckOf: c.recheckOf } : {}),
    versions: c.versions,
    cached: c.cached,
    onTrial: (t, done, planned, spent) => {
      const what = t.error ? `error: ${t.error.slice(0, 80)}` : t.flaky ? "checker disagreed with itself" : t.pass ? "pass" : "fail";
      const line = `  [${done}/${planned}] ${t.rule} ${t.arm} #${t.trial}: ${what} (${t.seconds}s${t.costUsd !== undefined ? `, $${t.costUsd.toFixed(3)}` : ""}; $${spent.toFixed(2)} so far)`;
      if (c.io.progress) c.io.progress(line);
      else c.say(line);
    },
  });
}

function finish(result: RunResult, io: CliIo, v: { json: boolean; quiet: boolean }, style: { plain: boolean; color: boolean }, resultsDir: string): number {
  const s = summarize(result);
  writeFileSync(join(resultsDir, `${result.id}.html`), renderHtml(s));
  writeFileSync(join(resultsDir, `${result.id}-card.svg`), renderCard(s));
  if (v.json) io.stdout(renderJson(s));
  else if (v.quiet) io.stdout(result.agents.map((a) => `${a}: ${VERDICTS.map((x) => `${s.counts[a]![x.id]} ${x.id}`).join(", ")}`).join("\n"));
  else {
    io.stdout(`\n${renderText(s, style)}`);
    // git reports the real path; compare against the real cwd so symlinked folders (macOS /var) don't show as ../../..
    const rel = (f: string) => (relative(realpathSync.native(io.cwd), join(resultsDir, f)) || f).replace(/\\/g, "/");
    io.stdout(`\n  Report: ${rel(`${result.id}.html`)}${style.plain ? ", " : " · "}card: ${rel(`${result.id}-card.svg`)}${style.plain ? ", " : " · "}data and logs: ${rel(`${result.id}.json`)}`);
  }
  return s.verdicts.some((x) => x.verdict === "ignored") ? 1 : 0;
}

/** SF3: per probe, the full rules file against the minimal one; behavior holds unless the minimal file does clearly worse. */
function finishMinimal(result: RunResult, io: CliIo, v: { json: boolean }): number {
  const count = (rule: string, arm: string) => {
    const ts = result.trials.filter((t) => t.rule === rule && t.arm === arm && t.pass !== undefined);
    return { pass: ts.filter((t) => t.pass).length, n: ts.length };
  };
  const rows = [...new Set(result.trials.map((t) => t.rule))].map((rule) => {
    const full = count(rule, "with");
    const minimal = count(rule, "minimal");
    const worse = full.n > 0 && minimal.n > 0 && fisherGreater(full.pass, full.n, minimal.pass, minimal.n) < 0.05;
    return { rule, text: result.rules.find((r) => r.id === rule)?.text ?? "", removed: result.removed?.includes(rule) ?? false, full, minimal, worse };
  });
  const worse = rows.filter((r) => r.worse);
  if (v.json) io.stdout(JSON.stringify({ id: result.id, removed: result.removed ?? [], stopped: result.stopped ?? null, holds: !worse.length, rules: rows }, null, 2));
  else {
    io.stdout("");
    for (const r of rows) io.stdout(`  ${r.rule.padEnd(8)} full: ${`${r.full.pass}/${r.full.n}`.padEnd(6)} minimal: ${`${r.minimal.pass}/${r.minimal.n}`.padEnd(6)} ${r.worse ? "WORSE" : "holds"}  ${r.removed ? "(removed) " : ""}${r.text.length > 60 ? `${r.text.slice(0, 59)}…` : r.text}`);
    io.stdout(
      worse.length
        ? `\n  The minimal file changed behavior on ${worse.length} probe${worse.length === 1 ? "" : "s"} (${worse.map((r) => r.rule).join(", ")}). Put back the removed rules those probes depend on.`
        : `\n  Behavior holds on all ${rows.length} probes. The minimal file is in ruleproof/minimal/: copy it over your rules file.`,
    );
    if (result.stopped) io.stdout(`  Stopped early: ${result.stopped}.`);
  }
  return worse.length ? 1 : 0;
}

function finishRewrite(result: RunResult, io: CliIo, v: { json: boolean }): number {
  const arms = ["with", "without", ...Object.keys(result.rewrites ?? {})];
  const rows = arms.map((arm) => {
    const ts = result.trials.filter((t) => t.arm === arm && t.pass !== undefined);
    const pass = ts.filter((t) => t.pass).length;
    const [lo, hi] = wilson(pass, ts.length);
    return { arm, text: arm === "with" ? "(original)" : arm === "without" ? "(rule removed)" : result.rewrites![arm]!, pass, n: ts.length, ci: [lo, hi] as const };
  });
  if (v.json) return io.stdout(JSON.stringify({ id: result.id, stopped: result.stopped ?? null, arms: rows }, null, 2)), 0;
  io.stdout("");
  for (const r of rows) io.stdout(`  ${r.arm.padEnd(10)} ${`${r.pass}/${r.n}`.padStart(5)}  ${Math.round(r.ci[0] * 100)}–${Math.round(r.ci[1] * 100)}%  ${r.text}`);
  const without = rows[1]!;
  const best = rows.slice(2).sort((a, b) => b.pass / (b.n || 1) - a.pass / (a.n || 1))[0];
  const rate = (r: { pass: number; n: number }) => (r.n ? r.pass / r.n : 0);
  if (best && rate(best) - rate(without) >= 0.4 && rate(best) > rate(rows[0]!)) io.stdout(`\n  ${best.arm} works better. To adopt it, replace the rule in your rules file with:\n  ${best.text}`);
  else io.stdout("\n  No rewrite clearly beat the original. The rule may not be enforceable through instructions alone.");
  if (result.stopped) io.stdout(`  Stopped early: ${result.stopped}.`);
  return 0;
}

