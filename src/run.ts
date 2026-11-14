/** The experiment runner: disposable worktrees, one per trial, each with an exact rules variant. */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { runAgent, type AgentResult, type AgentSpec } from "./agents.js";
import { withoutRule, type Rule, type RulesSet } from "./parse.js";
import { check, type Probe } from "./probes.js";

const exec = promisify(execFile);

export type ArmName = "with" | "without" | "none" | `rewrite-${number}`;

export interface Arm {
  name: ArmName;
  /** Rules files to write (relative path → contents); null deletes the file. */
  files: Record<string, string | null>;
}

export interface Trial {
  agent: string;
  rule: string;
  arm: ArmName;
  trial: number;
  /** Undefined when the trial errored. */
  pass?: boolean;
  /** The checker gave different answers on the same result. */
  flaky?: boolean;
  error?: string;
  detail?: string;
  seconds: number;
  costUsd?: number;
  tokens?: number;
  /** sha256 of the agent's rules file in the worktree right before the agent started ("absent" if none). */
  rulesHash: string;
  expectedHash: string;
  log?: string;
}

export interface RunResult {
  id: string;
  startedAt: string;
  finishedAt?: string;
  entry: string;
  agents: string[];
  trialsPerArm: number;
  baseline: boolean;
  rules: Pick<Rule, "id" | "n" | "text" | "file" | "start" | "end">[];
  /** Estimated tokens of all rules files, sent with every turn. */
  rulesTokens: number;
  /** Per rule ID, estimated tokens of that rule's lines. */
  ruleTokens: Record<string, number>;
  planned: number;
  trials: Trial[];
  /** Why the run ended early, if it did. */
  stopped?: string;
  budget?: { usd?: number; seconds?: number };
  /** For rewrite runs: the candidate texts per arm. */
  rewrites?: Record<string, string>;
}

export class RunError extends Error {}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    return (await exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: "utf8", ...(env ? { env } : {}) })).stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new RunError(`git ${args[0]} failed: ${(e.stderr ?? e.message).trim()}`);
  }
}

/** Where an agent reads its rules: the entry file if it already has the agent's name, else that name at the root. */
export function rulesPathFor(entry: string, agent: AgentSpec): string {
  return basename(entry) === agent.rulesName ? entry : agent.rulesName;
}

/** The arms for one rule: all rules, all rules minus this one, and optionally no rules at all. */
export function armsFor(set: RulesSet, rule: Rule, agent: AgentSpec, baseline: boolean): Arm[] {
  const target = rulesPathFor(set.entry, agent);
  const place = (files: Record<string, string>): Record<string, string | null> => {
    const out: Record<string, string | null> = { ...files };
    if (target !== set.entry) out[target] = files[set.entry]!;
    return out;
  };
  const arms: Arm[] = [
    { name: "with", files: place(set.files) },
    { name: "without", files: place(withoutRule(set, rule)) },
  ];
  if (baseline) arms.push({ name: "none", files: Object.fromEntries([...Object.keys(set.files), target].map((f) => [f, null])) });
  return arms;
}

export const expectedHash = (arm: Arm, target: string) => {
  const c = arm.files[target];
  return c === null || c === undefined ? "absent" : sha256(c);
};

export interface Job {
  agent: AgentSpec;
  rule: Rule;
  probe: Probe;
  arm: Arm;
  trial: number;
}

export interface RunOptions {
  root: string;
  set: RulesSet;
  jobs: Job[];
  trialsPerArm: number;
  baseline: boolean;
  budgetUsd?: number;
  budgetSeconds?: number;
  concurrency: number;
  /** Results go to <root>/ruleproof/results/<id>.json, rewritten after every trial. */
  resultsDir: string;
  onTrial?: (t: Trial, done: number, planned: number, spentUsd: number) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  rewrites?: Record<string, string>;
}

export const newRunId = () => `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${randomBytes(2).toString("hex")}`;

/** Runs every job, each in its own disposable worktree; stops at the budget or on abort, keeping what finished. */
export async function runExperiment(o: RunOptions): Promise<RunResult> {
  const head = (await git(o.root, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "")).trim();
  if (!head) throw new RunError("The repository has no commits yet. Commit once so trials can start from a clean copy.");
  const id = newRunId();
  const tokens = (s: string) => Math.ceil(s.length / 4);
  const result: RunResult = {
    id,
    startedAt: new Date().toISOString(),
    entry: o.set.entry,
    agents: [...new Set(o.jobs.map((j) => j.agent.label))],
    trialsPerArm: o.trialsPerArm,
    baseline: o.baseline,
    rules: o.set.rules.map(({ id, n, text, file, start, end }) => ({ id, n, text, file, start, end })),
    rulesTokens: Object.values(o.set.files).reduce((s, c) => s + tokens(c), 0),
    ruleTokens: Object.fromEntries(o.set.rules.map((r) => [r.id, tokens(o.set.files[r.file]!.split("\n").slice(r.start, r.end + 1).join("\n"))])),
    planned: o.jobs.length,
    trials: [],
    ...(o.budgetUsd !== undefined || o.budgetSeconds !== undefined ? { budget: { ...(o.budgetUsd !== undefined ? { usd: o.budgetUsd } : {}), ...(o.budgetSeconds !== undefined ? { seconds: o.budgetSeconds } : {}) } } : {}),
    ...(o.rewrites ? { rewrites: o.rewrites } : {}),
  };
  mkdirSync(join(o.resultsDir, id, "logs"), { recursive: true });
  const save = () => writeFileSync(join(o.resultsDir, `${id}.json`), `${JSON.stringify(result, null, 2)}\n`);
  save();
  const scratch = mkdtempSync(join(tmpdir(), "ruleproof-"));
  const started = Date.now();
  let spent = 0;
  let next = 0;
  const costs: number[] = [];
  const stopReason = (): string | undefined => {
    if (o.signal?.aborted) return "interrupted";
    if (o.budgetSeconds !== undefined && (Date.now() - started) / 1000 >= o.budgetSeconds) return `time budget of ${Math.round(o.budgetSeconds / 60)} min reached`;
    if (o.budgetUsd !== undefined) {
      // Stop before a trial that would likely cross the budget, judged by the average so far.
      const avg = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : 0;
      if (spent >= o.budgetUsd || spent + avg > o.budgetUsd) return `budget of $${o.budgetUsd.toFixed(2)} reached ($${spent.toFixed(2)} spent)`;
    }
    return undefined;
  };

  const runOne = async (job: Job, slot: number): Promise<Trial> => {
    const dir = join(scratch, `t${slot}-${randomBytes(3).toString("hex")}`);
    const target = rulesPathFor(o.set.entry, job.agent);
    const want = expectedHash(job.arm, target);
    const trial: Trial = { agent: job.agent.label, rule: job.rule.id, arm: job.arm.name, trial: job.trial, seconds: 0, rulesHash: "", expectedHash: want };
    await git(o.root, ["worktree", "add", "--detach", "--quiet", dir, "HEAD"]);
    try {
      for (const [file, content] of Object.entries(job.arm.files)) {
        const p = join(dir, file);
        if (content === null) {
          if (existsSync(p)) unlinkSync(p);
        } else {
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, content);
        }
      }
      const env = { ...(o.env ?? process.env), GIT_AUTHOR_NAME: "ruleproof", GIT_AUTHOR_EMAIL: "ruleproof@localhost", GIT_COMMITTER_NAME: "ruleproof", GIT_COMMITTER_EMAIL: "ruleproof@localhost" };
      for (const cmd of job.probe.setup) {
        try {
          await exec(process.platform === "win32" ? "cmd" : "sh", process.platform === "win32" ? ["/d", "/s", "/c", cmd] : ["-c", cmd], { cwd: dir, env, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
        } catch (err) {
          throw new RunError(`setup command failed: ${cmd}: ${((err as { stderr?: string }).stderr ?? (err as Error).message).trim().slice(0, 300)}`);
        }
      }
      // A3: the agent must see exactly the intended variant.
      const tp = join(dir, target);
      trial.rulesHash = existsSync(tp) ? sha256(readFileSync(tp, "utf8")) : "absent";
      if (trial.rulesHash !== want) throw new RunError(`rules file in the worktree doesn't match the ${job.arm.name} variant (setup changed it?)`);
      // The agent's changes are measured against this commit.
      await git(dir, ["add", "-A"], env);
      await git(dir, ["commit", "--quiet", "--allow-empty", "--no-verify", "-m", "ruleproof: trial start"], env);
      const base = (await git(dir, ["rev-parse", "HEAD"])).trim();
      const r: AgentResult = await runAgent(job.agent, job.probe.task, dir, job.probe.timeoutSec, o.env ?? process.env, o.signal);
      trial.seconds = Math.round(r.seconds * 10) / 10;
      if (r.costUsd !== undefined) trial.costUsd = r.costUsd;
      if (r.tokens !== undefined) trial.tokens = r.tokens;
      const logName = `${job.agent.label.replace(/[^\w.-]+/g, "_")}-${job.rule.id}-${job.arm.name}-${job.trial}.log`;
      writeFileSync(join(o.resultsDir, id, "logs", logName), r.output);
      trial.log = join(id, "logs", logName).replace(/\\/g, "/");
      if (o.signal?.aborted) throw new RunError("interrupted");
      if (r.timedOut) throw new RunError(`agent timed out after ${job.probe.timeoutSec}s`);
      if (!r.ok) throw new RunError(`agent exited with ${r.exitCode ?? "a signal"}${r.output ? `: ${r.output.trim().split("\n").at(-1)!.slice(0, 200)}` : ""}`);
      // Run the checker twice: a checker that disagrees with itself can't be trusted.
      const a = await check(job.probe.checker, dir, base);
      const b = await check(job.probe.checker, dir, base);
      trial.detail = a.detail;
      if (a.pass !== b.pass) trial.flaky = true;
      else trial.pass = a.pass;
    } catch (err) {
      trial.error = (err as Error).message;
    } finally {
      await git(o.root, ["worktree", "remove", "--force", dir]).catch(() => rmSync(dir, { recursive: true, force: true }));
    }
    return trial;
  };

  const worker = async (slot: number) => {
    for (;;) {
      const reason = stopReason();
      if (reason) {
        result.stopped ??= reason;
        return;
      }
      const job = o.jobs[next++];
      if (!job) return;
      const t = await runOne(job, slot);
      if (t.error === "interrupted") {
        result.stopped ??= "interrupted";
        return;
      }
      result.trials.push(t);
      if (t.costUsd !== undefined) {
        spent += t.costUsd;
        costs.push(t.costUsd);
      }
      save();
      o.onTrial?.(t, result.trials.length, o.jobs.length, spent);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency, o.jobs.length)) }, (_, i) => worker(i)));
  } finally {
    await git(o.root, ["worktree", "prune"]).catch(() => "");
    rmSync(scratch, { recursive: true, force: true });
    result.finishedAt = new Date().toISOString();
    save();
  }
  return result;
}

/** Previous results in this repository, newest first. */
export function loadResults(resultsDir: string): RunResult[] {
  if (!existsSync(resultsDir)) return [];
  return readdirSync(resultsDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(join(resultsDir, f), "utf8")) as RunResult];
      } catch {
        return [];
      }
    });
}

/** Average cost and time per trial for an agent, from past results; undefined without history. */
export function history(resultsDir: string, agent: string): { usd?: number; seconds: number } | undefined {
  const ts = loadResults(resultsDir).flatMap((r) => r.trials.filter((t) => t.agent === agent && !t.error));
  if (!ts.length) return undefined;
  const costs = ts.filter((t) => t.costUsd !== undefined).map((t) => t.costUsd!);
  return { ...(costs.length ? { usd: costs.reduce((a, b) => a + b, 0) / costs.length } : {}), seconds: ts.reduce((a, t) => a + t.seconds, 0) / ts.length };
}
