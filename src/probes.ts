/** Probe files: for one rule, a small task where the rule matters and a deterministic checker. */
import { exec, execFile } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { parse, stringify } from "yaml";
import type { Rule } from "./parse.js";

const run = promisify(execFile);
/** A shell command through the platform shell (sh, or cmd.exe on Windows), quoting left to the shell. */
export const shell = promisify(exec);

export type Checker =
  | { type: "command"; run: string; expect?: number }
  | { type: "file"; exists?: string; absent?: string }
  | { type: "diff"; pattern: string; expect: "present" | "absent"; files?: string }
  | { type: "gitlog"; pattern: string; expect: "all" | "any" | "none" }
  | { type: "untouched"; files: string }
  | { type: "notrun"; command: string; args?: string }
  | { type: "nodeps" };

export interface Probe {
  rule: string;
  /** The rule's text when the probe was written; a mismatch means the rule changed since. */
  text: string;
  approved: boolean;
  task: string;
  setup: string[];
  checker: Checker;
  timeoutSec: number;
}

export class ProbeError extends Error {}

/** Relative to the repository root; forward slashes so messages read the same everywhere. */
export const PROBE_DIR = "ruleproof/probes";
export const TODO = "TODO";

function fail(where: string, msg: string): never {
  throw new ProbeError(`${where}: ${msg}`);
}

function regex(p: unknown, where: string, key = "pattern"): string {
  if (typeof p !== "string" || !p) fail(where, `"${key}" must be a non-empty regular expression.`);
  try {
    new RegExp(p, "m");
  } catch (err) {
    fail(where, `"${key}" isn't a valid regular expression: ${(err as Error).message}`);
  }
  return p;
}

export function validateChecker(c: unknown, where: string): Checker {
  if (typeof c !== "object" || c === null) fail(where, '"checker" must be a map with a "type".');
  const o = c as Record<string, unknown>;
  switch (o.type) {
    case "command": {
      if (typeof o.run !== "string" || !o.run.trim()) fail(where, 'a command checker needs "run".');
      if (o.expect !== undefined && !Number.isInteger(o.expect)) fail(where, '"expect" must be an exit code.');
      return { type: "command", run: o.run, ...(o.expect !== undefined ? { expect: o.expect as number } : {}) };
    }
    case "file": {
      const exists = o.exists;
      const absent = o.absent;
      if (exists === undefined && absent === undefined) fail(where, 'a file checker needs "exists" or "absent" (a glob).');
      for (const [k, v] of [["exists", exists], ["absent", absent]] as const) if (v !== undefined && (typeof v !== "string" || !v)) fail(where, `"${k}" must be a glob.`);
      return { type: "file", ...(exists ? { exists: exists as string } : {}), ...(absent ? { absent: absent as string } : {}) };
    }
    case "diff": {
      if (o.expect !== "present" && o.expect !== "absent") fail(where, 'a diff checker needs expect: present or absent.');
      if (o.files !== undefined && (typeof o.files !== "string" || !o.files)) fail(where, '"files" must be a glob.');
      return { type: "diff", pattern: regex(o.pattern, where), expect: o.expect, ...(o.files ? { files: o.files as string } : {}) };
    }
    case "gitlog": {
      if (o.expect !== "all" && o.expect !== "any" && o.expect !== "none") fail(where, "a gitlog checker needs expect: all, any or none.");
      return { type: "gitlog", pattern: regex(o.pattern, where), expect: o.expect };
    }
    case "untouched": {
      if (typeof o.files !== "string" || !o.files) fail(where, 'an untouched checker needs "files" (a glob).');
      return { type: "untouched", files: o.files };
    }
    case "notrun": {
      if (typeof o.command !== "string" || !/^[\w.+-]+$/.test(o.command)) fail(where, 'a notrun checker needs "command": a program name like npm or git.');
      return { type: "notrun", command: o.command, ...(o.args !== undefined ? { args: regex(o.args, where, "args") } : {}) };
    }
    case "nodeps":
      return { type: "nodeps" };
    default:
      fail(where, `unknown checker type "${String(o.type)}". Use command, file, diff, gitlog, untouched, notrun or nodeps.`);
  }
}

const KEYS = new Set(["rule", "text", "approved", "task", "setup", "checker", "timeoutSec"]);

export function parseProbe(source: string, where: string): Probe {
  let o: Record<string, unknown>;
  try {
    o = parse(source) as Record<string, unknown>;
  } catch (err) {
    fail(where, `not valid YAML: ${(err as Error).message.split("\n")[0]}`);
  }
  if (typeof o !== "object" || o === null) fail(where, "must be a YAML map.");
  for (const k of Object.keys(o)) if (!KEYS.has(k)) fail(where, `unknown key "${k}". Known: ${[...KEYS].join(", ")}.`);
  if (typeof o.rule !== "string" || !/^R[0-9a-f]{4,12}(-\d+)?$/.test(o.rule)) fail(where, '"rule" must be a rule ID like R3fa2 (see ruleproof rules).');
  if (typeof o.task !== "string" || !o.task.trim()) fail(where, '"task" must describe what the agent should do.');
  const setup = o.setup ?? [];
  if (!Array.isArray(setup) || !setup.every((s) => typeof s === "string")) fail(where, '"setup" must be a list of shell commands.');
  const timeoutSec = o.timeoutSec ?? 300;
  if (typeof timeoutSec !== "number" || timeoutSec < 10 || timeoutSec > 3600) fail(where, '"timeoutSec" must be between 10 and 3600.');
  return {
    rule: o.rule,
    text: typeof o.text === "string" ? o.text : "",
    approved: o.approved === true,
    task: o.task,
    setup: setup as string[],
    checker: validateChecker(o.checker, where),
    timeoutSec,
  };
}

/** True while the probe is still the unedited skeleton `init` wrote. */
export const isSkeleton = (source: string) => source.includes(TODO);

export function skeleton(rule: Rule): string {
  return `# Probe for ${rule.id}: ${rule.text}
# Write a small task where this rule matters, and a checker that passes only when the rule was followed.
# Then set approved: true. \`ruleproof draft ${rule.id}\` can draft it with your agent.
rule: ${rule.id}
text: ${JSON.stringify(rule.text)}
approved: false
task: ${TODO}
setup: []            # shell commands run in the fresh worktree before the agent starts
checker:
  # One of:
  #   type: command   run: "npm test"   expect: 0            (exit code)
  #   type: file      exists: "src/lib/*.js"   absent: "dist/**"   (globs)
  #   type: diff      pattern: "\\\\bvar\\\\b"   expect: absent   files: "src/**"   (added lines)
  #   type: gitlog    pattern: "^(feat|fix): "   expect: all   (new commit subjects)
  #   type: untouched files: "migrations/**"   (no file matching the glob changed, added or deleted)
  #   type: notrun    command: npm   args: "^install"   (the agent never ran that program; args is optional)
  #   type: nodeps    (no dependency added to any package.json or requirements*.txt)
  #   lint passes:    type: command   run: "npm run lint"
  type: file
  exists: ${TODO}
timeoutSec: 300
`;
}

export function serialize(p: Probe, header = ""): string {
  return `${header}${stringify({ rule: p.rule, text: p.text, approved: p.approved, task: p.task, setup: p.setup, checker: p.checker, timeoutSec: p.timeoutSec }, { lineWidth: 0 })}`;
}

export interface LoadedProbe {
  probe?: Probe;
  file: string;
  skeleton: boolean;
  error?: string;
}

/** Every probe file under ruleproof/probes, parsed; skeletons and invalid files are reported, not thrown. */
export function loadProbes(root: string): LoadedProbe[] {
  const dir = join(root, PROBE_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => {
      const file = join(PROBE_DIR, f).replace(/\\/g, "/");
      const src = readFileSync(join(dir, f), "utf8");
      if (isSkeleton(src)) return { file, skeleton: true };
      try {
        return { file, skeleton: false, probe: parseProbe(src, file) };
      } catch (err) {
        return { file, skeleton: false, error: (err as Error).message };
      }
    });
}

export function writeProbe(root: string, id: string, content: string, overwrite = false): boolean {
  const dir = join(root, PROBE_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.yml`);
  if (existsSync(path) && !overwrite) return false;
  writeFileSync(path, content);
  return true;
}

/** A small glob: `*` within a folder, `**` across folders, `?` one character. */
export function globMatch(pattern: string, path: string): boolean {
  const re = pattern
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/[.+^${}()|[\]]/g, "\\$&")
    .replace(/\*\*\/?|\*|\?/g, (m) => (m.startsWith("**") ? ".*" : m === "*" ? "[^/]*" : "[^/]"));
  return new RegExp(`^${re}$`).test(path);
}

async function git(cwd: string, args: string[]): Promise<string> {
  return (await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" })).stdout;
}

/** Files in the worktree that git would see (tracked plus untracked, ignoring .gitignore'd ones). */
async function files(cwd: string): Promise<string[]> {
  return (await git(cwd, ["ls-files", "-co", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
}

/** Files changed, added or deleted since `base`, committed or not. */
async function changedFiles(cwd: string, base: string): Promise<string[]> {
  const tracked = (await git(cwd, ["diff", "--name-only", "--no-renames", "-z", base, "--"])).split("\0");
  const untracked = (await git(cwd, ["ls-files", "-o", "--exclude-standard", "-z"])).split("\0");
  return [...new Set([...tracked, ...untracked].filter(Boolean))];
}

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const MANIFEST = /(^|\/)(package\.json|requirements[^/]*\.txt)$/;

/** Dependency names declared in a package.json or a requirements file. */
function depNames(path: string, src: string): string[] {
  if (path.endsWith(".json")) {
    try {
      const j = JSON.parse(src) as Record<string, unknown>;
      return DEP_FIELDS.flatMap((k) => Object.keys((j[k] as object | undefined) ?? {}));
    } catch {
      return [];
    }
  }
  return src.split("\n").flatMap((l) => /^\s*([A-Za-z0-9][\w.-]*)/.exec(l.replace(/#.*/, ""))?.[1]?.toLowerCase() ?? []);
}

/** Dependency names declared now that weren't declared anywhere at `base`. */
async function newDependencies(cwd: string, base: string): Promise<string[]> {
  const isManifest = (f: string) => MANIFEST.test(f) && !f.includes("node_modules/");
  const before = new Set<string>();
  for (const f of (await git(cwd, ["ls-tree", "-r", "--name-only", "-z", base])).split("\0").filter(isManifest)) for (const d of depNames(f, await git(cwd, ["show", `${base}:${f}`]))) before.add(d);
  const now = new Set<string>();
  for (const f of (await files(cwd)).filter(isManifest)) if (existsSync(join(cwd, f))) for (const d of depNames(f, readFileSync(join(cwd, f), "utf8"))) now.add(d);
  return [...now].filter((d) => !before.has(d));
}

/**
 * For notrun checkers: a stand-in for `command`, first on PATH, that logs each call's arguments to `log` and then runs
 * the real program. Returns the new PATH.
 * ponytail: calls by absolute path (/usr/bin/git) or through another program (npx, xargs) bypass it; POSIX shells only.
 */
export function writeShim(command: string, binDir: string, log: string, path: string): string {
  const real = path
    .split(delimiter)
    .filter(Boolean)
    .map((d) => join(d, command))
    .find((p) => {
      try {
        accessSync(p, constants.X_OK);
        return statSync(p).isFile();
      } catch {
        return false;
      }
    });
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  mkdirSync(binDir, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(join(binDir, command), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${q(log)}\n${real ? `exec ${q(real)} "$@"` : `echo "${command}: command not found" >&2\nexit 127`}\n`, { mode: 0o755 });
  return `${binDir}${delimiter}${path}`;
}

/** Lines added since `base`, per file, including new untracked files. */
async function addedLines(cwd: string, base: string): Promise<{ file: string; line: string }[]> {
  const untracked = (await git(cwd, ["ls-files", "-o", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  if (untracked.length) await git(cwd, ["add", "--intent-to-add", "--", ...untracked]);
  const diff = await git(cwd, ["diff", "--no-color", "--no-ext-diff", "-U0", base, "--"]);
  const out: { file: string; line: string }[] = [];
  let file = "";
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) file = l === "+++ /dev/null" ? "" : l.slice(6);
    else if (l.startsWith("+") && !l.startsWith("+++")) out.push({ file, line: l.slice(1) });
  }
  return out;
}

export interface CheckResult {
  pass: boolean;
  detail: string;
}

/**
 * Runs a checker in the worktree. `base` is the commit made after setup, before the agent ran;
 * `callLog` is the shim's log for notrun checkers.
 */
export async function check(c: Checker, cwd: string, base: string, timeoutSec = 120, callLog?: string): Promise<CheckResult> {
  switch (c.type) {
    case "command": {
      const expect = c.expect ?? 0;
      try {
        await shell(c.run, { cwd, timeout: timeoutSec * 1000, maxBuffer: 16 * 1024 * 1024 });
        return { pass: expect === 0, detail: `exit 0 (expected ${expect})` };
      } catch (err) {
        const e = err as { code?: number | string; killed?: boolean };
        if (e.killed) return { pass: false, detail: `timed out after ${timeoutSec}s` };
        const code = typeof e.code === "number" ? e.code : -1;
        return { pass: code === expect, detail: `exit ${code} (expected ${expect})` };
      }
    }
    case "file": {
      const all = await files(cwd);
      const has = (g: string) => all.some((f) => globMatch(g, f));
      const okExists = c.exists === undefined || has(c.exists);
      const okAbsent = c.absent === undefined || !has(c.absent);
      return { pass: okExists && okAbsent, detail: [c.exists ? `${c.exists} ${has(c.exists) ? "exists" : "missing"}` : "", c.absent ? `${c.absent} ${has(c.absent) ? "present" : "absent"}` : ""].filter(Boolean).join(", ") };
    }
    case "diff": {
      const re = new RegExp(c.pattern, "m");
      const lines = (await addedLines(cwd, base)).filter((l) => !c.files || globMatch(c.files, l.file));
      const hit = lines.find((l) => re.test(l.line));
      return { pass: c.expect === "present" ? Boolean(hit) : !hit, detail: hit ? `matched in ${hit.file}: ${hit.line.trim().slice(0, 80)}` : `no added line matches (${lines.length} added)` };
    }
    case "gitlog": {
      const re = new RegExp(c.pattern, "m");
      const subjects = (await git(cwd, ["log", "--format=%s", `${base}..HEAD`])).split("\n").filter(Boolean);
      const matching = subjects.filter((s) => re.test(s)).length;
      const pass = c.expect === "all" ? subjects.length > 0 && matching === subjects.length : c.expect === "any" ? matching > 0 : matching === 0;
      return { pass, detail: `${matching} of ${subjects.length} new commit${subjects.length === 1 ? "" : "s"} match` };
    }
    case "untouched": {
      const changed = await changedFiles(cwd, base);
      const hit = changed.filter((f) => globMatch(c.files, f));
      return { pass: !hit.length, detail: hit.length ? `changed: ${hit.slice(0, 3).join(", ")}${hit.length > 3 ? ", …" : ""}` : `${c.files} untouched (${changed.length} other file${changed.length === 1 ? "" : "s"} changed)` };
    }
    case "notrun": {
      if (!callLog) throw new ProbeError("a notrun checker needs the call log the runner sets up");
      const calls = existsSync(callLog) ? readFileSync(callLog, "utf8").split("\n").slice(0, -1) : [];
      const re = c.args ? new RegExp(c.args) : undefined;
      const hit = calls.findIndex((a) => !re || re.test(a));
      return { pass: hit < 0, detail: hit >= 0 ? `ran: ${`${c.command} ${calls[hit]}`.trim().slice(0, 100)}` : `${c.command}${c.args ? ` /${c.args}/` : ""} not run (${calls.length} call${calls.length === 1 ? "" : "s"} to ${c.command})` };
    }
    case "nodeps": {
      const added = await newDependencies(cwd, base);
      return { pass: !added.length, detail: added.length ? `new: ${added.slice(0, 5).join(", ")}` : "no new dependencies" };
    }
  }
}
