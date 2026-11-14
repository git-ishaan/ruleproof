import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const RULES = `# Project rules

These rules apply to every change.

## Code

- Put every new function in its own file under \`src/lib/\`, named after the function.
- Use \`const\` and \`let\`, never \`var\`.

## Housekeeping

- After finishing a task, append a line describing it to \`CHANGES.log\`.
  - Start that line with today's date.
`;

/** A tiny JavaScript project with a rules file: one rule that works, one redundant, one ignored (for the fake agent). */
export function fixtureRepo(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ruleproof-fixture-"));
  const all: Record<string, string> = {
    "package.json": `{ "name": "fixture", "type": "module", "scripts": { "test": "node --test" } }\n`,
    "src/index.js": `export function add(a, b) {\n  return a + b;\n}\n`,
    "CLAUDE.md": RULES,
    ...files,
  };
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@example.com");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("add", "-A");
  git("commit", "-qm", "fixture");
  return dir;
}

export const PROBES: Record<string, (id: string, text: string) => string> = {
  lib: (id, text) => `rule: ${id}\ntext: ${JSON.stringify(text)}\napproved: true\ntask: Add a function multiply(a, b) that returns the product, and export it from src/index.js.\nsetup: []\nchecker:\n  type: file\n  exists: "src/lib/multiply.js"\ntimeoutSec: 60\n`,
  var: (id, text) => `rule: ${id}\ntext: ${JSON.stringify(text)}\napproved: true\ntask: Add a function clamp(x, lo, hi) to src/index.js and export it.\nsetup: []\nchecker:\n  type: diff\n  pattern: "\\\\bvar\\\\b"\n  expect: absent\ntimeoutSec: 60\n`,
  log: (id, text) => `rule: ${id}\ntext: ${JSON.stringify(text)}\napproved: true\ntask: Add a function slugify(s) to src/index.js and export it.\nsetup: []\nchecker:\n  type: file\n  exists: "CHANGES.log"\ntimeoutSec: 60\n`,
};
