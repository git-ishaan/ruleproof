/** Splits an agent rules file (CLAUDE.md, AGENTS.md, GEMINI.md) into individually addressable rules. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface Rule {
  /** Stable ID from the rule's file and text: "R3fa2". Unchanged when other rules are edited or moved. */
  id: string;
  /** 1-based position across all files, for display. */
  n: number;
  /** File the rule lives in, relative to the repository root, with forward slashes. */
  file: string;
  /** The rule as one line of text. */
  text: string;
  /** Headings above the rule, outermost first. */
  headings: string[];
  /** 0-based line range in the file, including nested items and attached code blocks. */
  start: number;
  end: number;
  /** ID of the list item this one is nested under. */
  parent?: string;
}

export interface RulesSet {
  /** The entry file, relative to the root. */
  entry: string;
  /** Every file involved (entry plus imports), relative path → contents. */
  files: Record<string, string>;
  rules: Rule[];
}

export class ParseError extends Error {}

const LIST = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+(.*)$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
const IMPORT = /^\s*(?:[-*+]\s+)?@((?:~\/|\.{1,2}\/|\/)?[\w./~-]+\.\w+)\s*$/;

/** Plain text for display and hashing: emphasis and code marks dropped, spaces collapsed. */
export const clean = (s: string) => s.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();

const indentOf = (s: string) => s.replace(/\t/g, "    ").match(/^ */)![0].length;

interface Block {
  text: string;
  start: number;
  end: number;
  indent: number;
  list: boolean;
  headings: string[];
}

/** Rule-shaped blocks in one file (imports and headings excluded). */
function blocks(content: string): { blocks: Block[]; imports: { path: string; line: number }[] } {
  const lines = content.split(/\r?\n/);
  const out: Block[] = [];
  const imports: { path: string; line: number }[] = [];
  const headings: { level: number; text: string }[] = [];
  let cur: Block | undefined;
  let fence: string | undefined;
  let inComment = false;
  const close = () => {
    if (cur) out.push(cur);
    cur = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      if (cur) cur.end = i;
      if (line.trim().startsWith(fence)) fence = undefined;
      continue;
    }
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      // A code block belongs to the item or paragraph it follows; on its own it isn't a rule.
      fence = f[1];
      if (cur) cur.end = i;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    if (!line.trim()) {
      // A blank line ends a paragraph; a list item may continue after it if the next line is indented.
      if (cur && !cur.list) close();
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      close();
      const level = h[1]!.length;
      while (headings.length && headings.at(-1)!.level >= level) headings.pop();
      headings.push({ level, text: clean(h[2]!) });
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      close();
      continue;
    }
    const imp = IMPORT.exec(line);
    if (imp) {
      close();
      imports.push({ path: imp[1]!, line: i });
      continue;
    }
    const li = LIST.exec(line);
    if (li) {
      close();
      cur = { text: li[2]!, start: i, end: i, indent: indentOf(li[1]!), list: true, headings: headings.map((x) => x.text) };
      continue;
    }
    if (cur && (!cur.list || indentOf(line) > cur.indent)) {
      // Continuation of the current item or paragraph.
      cur.text += ` ${line.trim()}`;
      cur.end = i;
      continue;
    }
    close();
    cur = { text: line.trim().replace(/^>\s?/, ""), start: i, end: i, indent: indentOf(line), list: false, headings: headings.map((x) => x.text) };
  }
  close();
  return { blocks: out, imports };
}

function resolveImport(path: string, fromFile: string): string {
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(dirname(fromFile), path);
}

/**
 * Parses the rules file at `entry` (absolute), following `@path` imports up to 5 levels deep,
 * as Claude Code does. Imports outside `root` are read but reported with an absolute path.
 */
export function parseRules(entry: string, root: string, readFile: (p: string) => string = (p) => readFileSync(p, "utf8")): RulesSet {
  const files: Record<string, string> = {};
  const rules: Rule[] = [];
  const rel = (p: string) => {
    const r = relative(root, p);
    return (r.startsWith("..") || isAbsolute(r) ? p : r).replace(/\\/g, "/");
  };
  const visit = (abs: string, depth: number, seen: Set<string>) => {
    const name = rel(abs);
    if (seen.has(abs) || name in files) return;
    let content: string;
    try {
      content = readFile(abs);
    } catch {
      if (depth === 0) throw new ParseError(`Can't read ${name}.`);
      return; // A missing import is skipped, like Claude Code does.
    }
    files[name] = content;
    const { blocks: bs, imports } = blocks(content);
    const stack: { indent: number; id: string; end: number }[] = [];
    const mine: Rule[] = [];
    for (const b of bs) {
      const text = clean(b.text);
      if (!text) continue;
      while (stack.length && (!b.list || stack.at(-1)!.indent >= b.indent)) stack.pop();
      const parent = b.list ? stack.at(-1)?.id : undefined;
      const r: Rule = { id: "", n: 0, file: name, text, headings: b.headings, start: b.start, end: b.end, ...(parent ? { parent } : {}) };
      mine.push(r);
      if (b.list) stack.push({ indent: b.indent, id: String(mine.length - 1), end: b.end });
    }
    // Parents (by index for now) cover their nested items' lines.
    for (const r of mine) if (r.parent !== undefined) for (let p: Rule | undefined = mine[Number(r.parent)]; p; p = p.parent !== undefined ? mine[Number(p.parent)] : undefined) p.end = Math.max(p.end, r.end);
    const base = rules.length;
    rules.push(...mine.map((r) => (r.parent !== undefined ? { ...r, parent: String(base + Number(r.parent)) } : r)));
    if (depth < 5) for (const imp of imports) visit(resolveImport(imp.path, abs), depth + 1, new Set([...seen, abs]));
  };
  visit(entry, 0, new Set());
  // Stable IDs: a hash of file and text, lengthened on collision; duplicates get a suffix.
  const used = new Set<string>();
  const ids = rules.map((r) => {
    const h = createHash("sha1").update(`${r.file}\n${r.text.toLowerCase()}`).digest("hex");
    for (let len = 4; len <= 12; len++) {
      const id = `R${h.slice(0, len)}`;
      if (!used.has(id)) return used.add(id), id;
    }
    let k = 2;
    while (used.has(`R${h.slice(0, 12)}-${k}`)) k++;
    const id = `R${h.slice(0, 12)}-${k}`;
    return used.add(id), id;
  });
  rules.forEach((r, i) => {
    r.id = ids[i]!;
    r.n = i + 1;
    if (r.parent !== undefined) r.parent = ids[Number(r.parent)]!;
  });
  return { entry: rel(entry), files, rules };
}

/** The rules files with one rule (and anything nested under it) removed. */
export function withoutRule(set: RulesSet, rule: Rule): Record<string, string> {
  const lines = set.files[rule.file]!.split("\n");
  lines.splice(rule.start, rule.end - rule.start + 1);
  return { ...set.files, [rule.file]: lines.join("\n") };
}

/** The rules files with several rules removed (SF3); overlapping ranges, like a parent and its nested items, are fine. */
export function withoutRules(set: RulesSet, rules: Rule[]): Record<string, string> {
  const drop = new Map<string, Set<number>>();
  for (const r of rules) {
    const lines = drop.get(r.file) ?? drop.set(r.file, new Set()).get(r.file)!;
    for (let i = r.start; i <= r.end; i++) lines.add(i);
  }
  return Object.fromEntries(Object.entries(set.files).map(([f, c]) => [f, drop.has(f) ? c.split("\n").filter((_, i) => !drop.get(f)!.has(i)).join("\n") : c]));
}

/** The rules files with one rule's text replaced (for testing rewrites). Nested items are kept. */
export function withRewrite(set: RulesSet, rule: Rule, text: string): Record<string, string> {
  const lines = set.files[rule.file]!.split("\n");
  const first = lines[rule.start]!;
  const li = LIST.exec(first);
  const prefix = li ? first.slice(0, first.length - li[2]!.length) : "";
  // Own lines end where the first nested item starts.
  const nested = set.rules.find((r) => r.parent === rule.id && r.file === rule.file);
  const ownEnd = nested ? nested.start - 1 : rule.end;
  lines.splice(rule.start, ownEnd - rule.start + 1, `${prefix}${text}`);
  return { ...set.files, [rule.file]: lines.join("\n") };
}

/** Rough token count: about 4 characters per token for English prose and code. */
export const estimateTokens = (s: string) => Math.ceil(s.length / 4);

/** Finds the default rules file in a repository. */
export function findRulesFile(root: string, agent = "claude"): string | undefined {
  const names = agent === "codex" ? ["AGENTS.md", "CLAUDE.md"] : agent === "gemini" ? ["GEMINI.md", "AGENTS.md", "CLAUDE.md"] : ["CLAUDE.md", ".claude/CLAUDE.md", "AGENTS.md"];
  return names.map((n) => join(root, n)).find((p) => existsSync(p));
}
