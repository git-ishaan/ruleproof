/** Headless agent adapters: run a task in a directory, report what it cost. */
import { execFileSync, spawn } from "node:child_process";

export interface AgentSpec {
  /** claude, codex, gemini, or custom. */
  kind: "claude" | "codex" | "gemini" | "custom";
  model?: string;
  /** For custom agents: the command line; the task is passed in RULEPROOF_TASK and on stdin. */
  command?: string;
  /** Display name: "claude:haiku". */
  label: string;
  /** The file this agent reads its rules from. */
  rulesName: string;
}

export interface AgentResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  seconds: number;
  /** Notional API cost reported by the agent, when it reports one. */
  costUsd?: number;
  tokens?: number;
  /** The model(s) the agent reported using, comma-separated. */
  model?: string;
  output: string;
}

export class AgentError extends Error {}

const RULES_NAME = { claude: "CLAUDE.md", codex: "AGENTS.md", gemini: "GEMINI.md" } as const;

/** Parses "claude", "claude:haiku", "codex:gpt-5-codex", "gemini". Custom agents come from --agent-cmd. */
export function parseAgent(s: string, command?: string, rulesName?: string): AgentSpec {
  if (command) return { kind: "custom", command, label: s && s !== "custom" ? s : "custom", rulesName: rulesName ?? "CLAUDE.md" };
  const [kind, ...rest] = s.split(":");
  const model = rest.join(":") || undefined;
  if (kind !== "claude" && kind !== "codex" && kind !== "gemini") throw new AgentError(`Unknown agent "${kind}". Use claude, codex or gemini (optionally with a model, like claude:haiku), or --agent-cmd for another CLI.`);
  return { kind, ...(model ? { model } : {}), label: s, rulesName: rulesName ?? RULES_NAME[kind] };
}

/**
 * Command lines for each agent's headless mode, as verified in Phase 0 (docs/phase0.md).
 * Claude Code loads only project settings, so the user's own CLAUDE.md, hooks and MCP servers
 * stay out of the experiment.
 */
export function agentCommand(a: AgentSpec, task: string): { bin: string; args: string[]; shell: boolean } {
  switch (a.kind) {
    case "claude":
      return {
        bin: "claude",
        args: ["-p", task, "--output-format", "json", "--setting-sources", "project", "--strict-mcp-config", "--no-session-persistence", "--dangerously-skip-permissions", ...(a.model ? ["--model", a.model] : [])],
        shell: false,
      };
    case "codex":
      // codex-cli 0.144: exec is non-interactive; the sandbox allows writes inside the worktree only.
      return { bin: "codex", args: ["exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "--json", ...(a.model ? ["--model", a.model] : []), task], shell: false };
    case "gemini":
      // Gemini CLI 0.22: the prompt is positional (-p is deprecated); --yolo accepts actions.
      return { bin: "gemini", args: ["--yolo", "--output-format", "json", ...(a.model ? ["--model", a.model] : []), task], shell: false };
    case "custom":
      return { bin: a.command!, args: [], shell: true };
  }
}

/** The agent CLI's version, for the cache (SF1) and model-change checks (SF5); custom agents are known by their command. */
export function agentVersion(a: AgentSpec, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (a.kind === "custom") return `custom: ${a.command}`;
  try {
    return execFileSync(a.kind, ["--version"], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"], env }).trim().split("\n")[0] || undefined;
  } catch {
    return undefined;
  }
}

/** Cost, tokens and model from an agent's JSON output, when it prints any. */
export function usage(output: string): { costUsd?: number; tokens?: number; model?: string; isError?: boolean } {
  const objects: Record<string, unknown>[] = [];
  for (const line of output.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      objects.push(JSON.parse(t) as Record<string, unknown>);
    } catch {
      // not JSON
    }
  }
  if (!objects.length) {
    // One pretty-printed object (Gemini CLI), possibly after log lines on stderr.
    const start = output.search(/^\{\s*$/m);
    try {
      objects.push(JSON.parse(start >= 0 ? output.slice(start, output.lastIndexOf("}") + 1) : output) as Record<string, unknown>);
    } catch {
      return {};
    }
  }
  let costUsd: number | undefined;
  let tokens: number | undefined;
  let isError = false;
  const models = new Set<string>();
  for (const o of objects) {
    if (o.is_error === true || (o.error && typeof o.error === "object")) isError = true;
    // Claude Code: modelUsage per model. Gemini CLI: stats.models per model, with tokens.total.
    for (const m of Object.keys((o.modelUsage as object | undefined) ?? {})) models.add(m);
    const gm = (o.stats as { models?: Record<string, { tokens?: { total?: number } }> } | undefined)?.models;
    for (const [m, v] of Object.entries(gm ?? {})) {
      models.add(m);
      if (typeof v.tokens?.total === "number") tokens = (tokens ?? 0) + v.tokens.total;
    }
    if (typeof o.total_cost_usd === "number") costUsd = (costUsd ?? 0) + o.total_cost_usd;
    const u = (o.usage ?? (o as { stats?: { usage?: unknown } }).stats?.usage) as Record<string, unknown> | undefined;
    if (u && typeof u === "object") {
      const sum = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].reduce((s, k) => s + (typeof u[k] === "number" ? (u[k] as number) : 0), 0);
      if (sum) tokens = (tokens ?? 0) + sum;
    }
  }
  return { ...(costUsd !== undefined ? { costUsd } : {}), ...(tokens !== undefined ? { tokens } : {}), ...(models.size ? { model: [...models].join(",") } : {}), ...(isError ? { isError } : {}) };
}

/** Runs the agent in `cwd` with a timeout; never throws for agent failures. */
export function runAgent(a: AgentSpec, task: string, cwd: string, timeoutSec: number, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<AgentResult> {
  const { bin, args, shell } = agentCommand(a, task);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, shell, env: { ...env, RULEPROOF_TASK: task }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    let output = "";
    const keep = (d: Buffer) => (output = (output + d.toString()).slice(-200_000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.stdin.on("error", () => {});
    child.stdin.end(a.kind === "custom" ? task : "");
    let timedOut = false;
    // Kill the whole process group: agents start their own children.
    const kill = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutSec * 1000);
    signal?.addEventListener("abort", kill, { once: true });
    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === "ENOENT") reject(new AgentError(`${bin} not found. Install ${a.kind === "claude" ? "Claude Code" : a.kind === "codex" ? "Codex" : a.kind === "gemini" ? "Gemini CLI" : "the agent"} and sign in, or pick another --agent.`));
      else reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      const { isError, ...u } = usage(output);
      resolve({ ok: code === 0 && !timedOut && !isError, exitCode: code, timedOut, seconds: (Date.now() - started) / 1000, ...u, output });
    });
  });
}
