/** The experiment runner: disposable worktrees, one per trial, each with an exact rules variant. */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { runAgent, type AgentResult, type AgentSpec } from "./agents.js";
import { withoutRule, type Rule, type RulesSet } from "./parse.js";
import { check, shell, writeShim, type Probe } from "./probes.js";

const exec = promisify(execFile);

export type ArmName = "with" | "without" | "none" | "minimal" | `rewrite-${number}`;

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
  /** Cache key: rules files, probe, agent and agent version (SF1). Absent when the agent's version is unknown. */
  key?: string;
  /** sha256 of the probe's task, setup, checker and timeout. */
  probeHash?: string;
  /** Copied from an earlier run with the same key instead of run again. */
  cached?: boolean;
  /** The model(s) the agent reported using. */
  model?: string;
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
  /** "minimal" for a minimal-rules confirmation run (SF3); absent for normal runs. */
  kind?: "minimal";
  /** For a minimal run: the rule IDs left out of the minimal file. */
  removed?: string[];
  /** Agent label → CLI version, as `<agent> --version` printed it. */
  versions?: Record<string, string>;
  /** For a recheck (SF5): the run it compares against. */
  recheckOf?: string;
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

export const probeHash = (p: Probe) => sha256(JSON.stringify([p.task, p.setup, p.checker, p.timeoutSec]));

/** SF1: two trials with the same key ran the same probe on the same rules files with the same agent and version. */
export function trialKey(job: Job, version: string): string {
  const files = Object.keys(job.arm.files)
    .sort()
    .map((f) => [f, job.arm.files[f]]);
  return sha256(JSON.stringify([files, probeHash(job.probe), job.agent.label, job.agent.command ?? "", version]));
}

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
  kind?: "minimal";
  removed?: string[];
  recheckOf?: string;
  /** Agent label → version; trials of agents with a known version get a cache key. */
  versions?: Record<string, string>;
  /** Jobs answered from earlier runs (see fromCache); they're recorded, not run. */
  cached?: Map<Job, Trial>;
}

/**
 * SF1: finished trials from earlier runs with exactly the same key, for each job that has one.
 * Trial n of a job reuses the n-th matching trial, oldest first, so --trials 10 after a 5-trial run runs only 5 more.
 * The repository's code isn't part of the key: after changing code a probe depends on, use --no-cache.
 */
export function fromCache(jobs: Job[], resultsDir: string, versions: Record<string, string>): Map<Job, Trial> {
  const pool = new Map<string, Trial[]>();
  for (const r of loadResults(resultsDir).reverse()) for (const t of r.trials) if (t.key && !t.cached && !t.error) pool.set(t.key, [...(pool.get(t.key) ?? []), t]);
  const out = new Map<Job, Trial>();
  for (const job of jobs) {
    const v = versions[job.agent.label];
    const hit = v ? pool.get(trialKey(job, v))?.[job.trial - 1] : undefined;
    if (hit) out.set(job, hit);
  }
  return out;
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
    ...(o.kind ? { kind: o.kind } : {}),
    ...(o.removed ? { removed: o.removed } : {}),
    ...(o.recheckOf ? { recheckOf: o.recheckOf } : {}),
    ...(o.versions && Object.keys(o.versions).length ? { versions: o.versions } : {}),
  };
  for (const job of o.jobs) {
    const hit = o.cached?.get(job);
    if (!hit) continue;
    const { costUsd: _cost, seconds: _s, ...rest } = hit;
    result.trials.push({ ...rest, agent: job.agent.label, rule: job.rule.id, arm: job.arm.name, trial: job.trial, seconds: 0, cached: true });
  }
  const todo = o.jobs.filter((j) => !o.cached?.has(j));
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
    const version = o.versions?.[job.agent.label];
    const trial: Trial = { agent: job.agent.label, rule: job.rule.id, arm: job.arm.name, trial: job.trial, seconds: 0, rulesHash: "", expectedHash: want, probeHash: probeHash(job.probe), ...(version ? { key: trialKey(job, version) } : {}) };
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
          await shell(cmd, { cwd: dir, env, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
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
      let agentEnv = o.env ?? process.env;
      let callLog: string | undefined;
      if (job.probe.checker.type === "notrun") {
        if (process.platform === "win32") throw new RunError("notrun checkers need a POSIX shell, so they don't run on Windows yet");
        // Outside the worktree, so the agent's diff doesn't include it.
        callLog = `${dir}-calls.log`;
        agentEnv = { ...agentEnv, PATH: writeShim(job.probe.checker.command, `${dir}-bin`, callLog, agentEnv.PATH ?? "") };
      }
      const r: AgentResult = await runAgent(job.agent, job.probe.task, dir, job.probe.timeoutSec, agentEnv, o.signal);
      trial.seconds = Math.round(r.seconds * 10) / 10;
      if (r.costUsd !== undefined) trial.costUsd = r.costUsd;
      if (r.tokens !== undefined) trial.tokens = r.tokens;
      if (r.model) trial.model = r.model;
      const logName = `${job.agent.label.replace(/[^\w.-]+/g, "_")}-${job.rule.id}-${job.arm.name}-${job.trial}.log`;
      writeFileSync(join(o.resultsDir, id, "logs", logName), r.output);
      trial.log = join(id, "logs", logName).replace(/\\/g, "/");
      if (o.signal?.aborted) throw new RunError("interrupted");
      if (r.timedOut) throw new RunError(`agent timed out after ${job.probe.timeoutSec}s`);
      if (!r.ok) throw new RunError(`agent exited with ${r.exitCode ?? "a signal"}${r.output ? `: ${r.output.trim().split("\n").at(-1)!.slice(0, 200)}` : ""}`);
      // Run the checker twice: a checker that disagrees with itself can't be trusted.
      const a = await check(job.probe.checker, dir, base, 120, callLog);
      const b = await check(job.probe.checker, dir, base, 120, callLog);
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
      const job = todo[next++];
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
    await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency, todo.length)) }, (_, i) => worker(i)));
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
  const ts = loadResults(resultsDir).flatMap((r) => r.trials.filter((t) => t.agent === agent && !t.error && !t.cached));
  if (!ts.length) return undefined;
  const costs = ts.filter((t) => t.costUsd !== undefined).map((t) => t.costUsd!);
  return { ...(costs.length ? { usd: costs.reduce((a, b) => a + b, 0) / costs.length } : {}), seconds: ts.reduce((a, t) => a + t.seconds, 0) / ts.length };
}
