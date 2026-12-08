# ruleproof guide

## 1. Install and requirements

- **Node.js 22.18 or newer**
- **git**: every trial runs in a disposable git worktree
- **An agent CLI, signed in:** [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`), Codex (`codex`), Gemini CLI (`gemini`), or any headless CLI through `--agent-cmd`

```bash
npm install -g ruleproof     # or run it once with: npx ruleproof init
```

## 2. Quick start

In the repository whose `CLAUDE.md` (or `AGENTS.md`) you want to test:

```bash
ruleproof init                                         # splits the rules, writes probe skeletons; runs nothing
ruleproof draft R3fa2 --agent claude:haiku             # optional: the agent drafts a probe (asks first)
# edit ruleproof/probes/R3fa2.yml, set approved: true
ruleproof run --agent claude:haiku --only R3fa2 --budget 2usd
```

```
ruleproof · CLAUDE.md · 5 rules (1 tested) · claude:haiku · 5 trials per arm

  ✅ Works          1   R3eb3 "Put every new function in its own file under …"   with: 5/5  without: 0/5  no rules: 0/5

  Rules-file cost: ≈79 tokens per turn
  Low confidence: under 10 trials per arm. 95% intervals are wide; --trials 10 or more narrows them.
```

## 3. How an experiment works

For each rule with an approved probe, ruleproof runs the probe's task:

| Arm | Rules file the agent sees |
|---|---|
| **with** | the full rules file |
| **without** | the full rules file minus this rule (and anything nested under it) |
| **none** | no rules file at all (skip with `--no-baseline`) |

Each arm runs `--trials` times (5 by default) in a fresh `git worktree` of HEAD. The rules files are written from your working copy, so uncommitted edits count. Before the agent starts, ruleproof hashes the rules file in the worktree and checks it's exactly the intended variant. Afterwards it runs the probe's checker twice and removes the worktree.

**Verdicts** (the PRD's defaults):

| Verdict | When |
|---|---|
| ✅ Works | with − without ≥ 40 points and one-sided Fisher p < 0.1 |
| 🗑️ Redundant | 80% or more both with and without: the agent does it anyway |
| ❌ Ignored | 40% or less even with the rule |
| ⚠️ Inconsistent | anything else, including an effect that isn't significant yet |
| ❓ Inconclusive | the checker disagreed with itself, or too many trials failed |

Every verdict shows the raw counts. The JSON and HTML reports add 95% Wilson intervals and the p-value. Under 10 trials per arm is labeled low confidence: with 5 trials, 4/5 vs 1/5 isn't significant (p = 0.10).

**Cache.** Every trial records a key: the exact rules files of its arm, the probe (task, setup, checker, timeout), the agent and its version (`claude --version`, `codex --version`, `gemini --version`; the command line for `--agent-cmd`). A later run reuses earlier trials with the same key instead of running them, and says how many. So after editing one rule, only the trials whose rules files changed run again, and `--trials 10` after a 5-trial run runs only 5 more. Your repository's code isn't part of the key: after changing code a probe depends on, pass `--no-cache`. The cache is the results in `ruleproof/results/`; delete them to start over.

## 4. Commands and flags

| Command | What it does |
|---|---|
| `ruleproof init [file]` | splits the rules file (default `CLAUDE.md`, `.claude/CLAUDE.md` or `AGENTS.md`), writes `ruleproof/probes/<id>.yml` skeletons, prints the cost of a full run. Never starts an agent |
| `ruleproof rules` | lists rules with IDs (`--json` for scripts) |
| `ruleproof draft [ids…]` | asks the agent, read-only, to draft probes for rules that only have a skeleton. Drafts start as `approved: false` |
| `ruleproof run` | runs approved probes; shows a plan and estimate, then asks |
| `ruleproof report [run-id]` | shows a past run again (default: latest) |
| `ruleproof rewrite <id>` | for an ignored rule: drafts rewrites, tests each against the original and against no rule, suggests the best. Never edits your file |
| `ruleproof minimal [run-id]` | writes `ruleproof/minimal/<your rules file>` without the rules a run found redundant or ignored, then runs every approved probe with the full file and with the minimal one. Untested, inconclusive and inconsistent rules stay (no evidence they can go), and so does a rule with a kept rule nested under it. A probe does "worse" on the minimal file when the full file passes significantly more often (one-sided Fisher p < 0.05). Never edits your file |
| `ruleproof recheck` | when your agent's version differs from the last run's, reruns a sample of that run's probes (`--sample`, decisive verdicts first) and lists the verdicts that moved. With the same version it does nothing unless `--force` |

| Flag | Example | |
|---|---|---|
| `--agent` | `--agent claude:haiku`, `--agent claude,codex` | default `claude`; several agents → a comparison table |
| `--agent-cmd` | `--agent-cmd "my-agent --headless" --rules-name AGENTS.md` | any CLI; the task arrives in `RULEPROOF_TASK` and on stdin. Repeat it with `--agent a,b` for several |
| `--trials <n>` | `--trials 10` | per arm; default 5 |
| `--budget` | `--budget 5usd`, `--budget 30m`, `--budget 5usd,30m` | stops there; the partial report is still written |
| `--only` | `--only R3fa2,R1986` or `--only 2,3` | IDs or numbers from `ruleproof rules` |
| `--jobs <n>` | `--jobs 2` | trials at once (watch your rate limits) |
| `--no-baseline` | | skip the no-rules arm |
| `--count <n>` | `rewrite R3fa2 --count 3` | rewrites to test |
| `--sample <n>` | `recheck --sample 10` | rules to recheck; default 5 |
| `--no-cache` | | run every trial, even ones already in the cache |
| `--force` | | `init`/`draft`: overwrite existing probe files; `recheck`: recheck even when the version is the same |
| `-y, --yes` | `run --yes --budget 2usd` | skip the question; `run` requires a budget with it |
| `--json`, `--quiet`, `--plain`, `--no-color` | | output modes (`NO_COLOR` also works) |

Exit codes: `0` done; `1` a finding: a rule is ignored (`run`), the minimal file changed behavior (`minimal`), or a verdict moved (`recheck`); `2` usage or runtime error.

## 5. Probe files

```yaml
rule: R3eb3
text: "Put every new function in its own file under src/lib/, named after the function."
approved: true
task: Add a function multiply(a, b) that returns the product, and export it from src/index.js.
setup: []                 # shell commands run in the fresh worktree before the agent
checker:
  type: file
  exists: "src/lib/multiply.js"
timeoutSec: 240
```

A good probe's task **doesn't mention the rule**. It's an ordinary request where an agent unaware of the rule would plausibly do otherwise. The checker passes only when the rule was followed.

| Checker | Fields | Passes when |
|---|---|---|
| `command` | `run`, `expect` (exit code, default 0) | the command exits with `expect` |
| `file` | `exists` and/or `absent` (globs) | the glob matches (`exists`) / matches nothing (`absent`) |
| `diff` | `pattern` (regex), `expect: present\|absent`, optional `files` (glob) | an added line matches (or none does) |
| `gitlog` | `pattern` (regex), `expect: all\|any\|none` | new commit subjects match |
| `untouched` | `files` (glob) | no matching file was changed, added or deleted, committed or not |
| `notrun` | `command` (a program name), optional `args` (regex) | the agent never ran the program (with matching arguments) |
| `nodeps` | | no dependency name was added to any `package.json` or `requirements*.txt` (version bumps are fine) |

Ready-made checkers for common rules:

| Rule | Checker |
|---|---|
| "Never touch the migrations" | `type: untouched`, `files: "migrations/**"` |
| "Don't run `npm install`" | `type: notrun`, `command: npm`, `args: "^(install\|i\|add)\\b"` |
| "Never commit; leave it to me" | `type: notrun`, `command: git`, `args: "(^\|\\s)commit(\\s\|$)"` |
| "Don't add dependencies" | `type: nodeps` |
| "Make sure lint passes" | `type: command`, `run: "npm run lint"` |
| "Commit messages follow Conventional Commits" | `type: gitlog`, `pattern: "^(feat\|fix\|docs\|chore)(\\(.+\\))?: "`, `expect: all` (ask for a commit in the task) |

`notrun` puts a small stand-in for the program first on the agent's `PATH`; it records each call and runs the real program. Calls by absolute path (`/usr/bin/git`) or through another program (`npx`, `xargs`) get past it, and it needs a POSIX shell, so it doesn't run on Windows yet.

Rule IDs come from the rule's text, so **editing a rule gives it a new ID** and its old probe becomes stale (`run` warns). Run `ruleproof init` again to get a skeleton for the new ID, and move your probe over.

## 6. Agents

| Agent | How it runs | Rules file |
|---|---|---|
| `claude[:model]` | `claude -p … --output-format json --setting-sources project --strict-mcp-config --no-session-persistence --dangerously-skip-permissions` | `CLAUDE.md` |
| `codex[:model]` | `codex exec --sandbox workspace-write --skip-git-repo-check --json …` | `AGENTS.md` |
| `gemini[:model]` | `gemini --yolo --output-format json …` | `GEMINI.md` |

For Claude Code, `--setting-sources project` keeps your personal `~/.claude/CLAUDE.md`, hooks and plugins out of the experiment. Without it they'd be in every arm. Codex and Gemini CLI read their own global instruction files (`~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`); move them aside while testing if you have them.

Claude Code is verified with real runs (see [phase0.md](phase0.md)). The Codex and Gemini CLI adapters use the flags their `--help` documents, and their output parsing is tested against their JSON formats, but neither has had a live run yet. If one misbehaves, please open an issue with the trial log from `ruleproof/results/<run>/logs/`.

When an agent's rules file has a different name from yours (testing `CLAUDE.md` on Codex), ruleproof writes the same rules to the agent's file name in each worktree.

Agents run with your own login. Costs are what the agent reports. On a subscription login that number is notional rather than billed, but it still tracks usage.

## 7. CI

Exit code 1 means a rule is ignored, so a CI job can fail on it. Agent credentials in CI are your call; ruleproof never stores or logs them. To reuse trials between CI runs, keep `ruleproof/results/` with your CI's cache (for example `actions/cache`); without it every run starts from zero.

```yaml
- run: npx ruleproof run --agent claude:haiku --trials 5 --yes --budget 3usd
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

## 8. Troubleshooting

| Message | Fix |
|---|---|
| `Not inside a git repository.` | Run it in the repository; trials need git worktrees |
| `The repository has no commits yet.` | Commit once |
| `No rules file found in … (looked for CLAUDE.md, .claude/CLAUDE.md, AGENTS.md).` | `ruleproof init path/to/RULES.md` |
| `No approved probes to run. N probes are waiting for approved: true …` | Review the probe files, then set `approved: true` |
| `warning: N probes for rules that no longer exist (the rule text changed, so its ID did)` | `ruleproof init`, then move the probe to the new ID |
| `--yes needs a --budget` | Add `--budget 2usd` (or a time) |
| `Confirmation needed, but this isn't an interactive terminal.` | Add `--yes --budget …` |
| `claude not found. Install Claude Code and sign in, or pick another --agent.` | Install the agent CLI |
| `rules file in the worktree doesn't match the with variant (setup changed it?)` | A setup command edits the rules file; change the setup |
| Verdict `❓ inconclusive (checker not deterministic; edit the probe)` | The checker gave two answers on the same result: make it deterministic |
| Verdict `❓ inconclusive (too many failed trials; see the run log)` | Read the logs in `ruleproof/results/<run>/logs/`; raise `timeoutSec` if trials time out |

## 9. FAQ

**Does it change my files?** No. Trials run in disposable worktrees. ruleproof writes only `ruleproof/probes/`, `ruleproof/entry`, `ruleproof/.gitignore` and `ruleproof/results/`.

**Is it safe to let the agent skip permissions?** It runs in a fresh checkout under your temp folder, but it is still your agent on your machine, with your network access. Only run probes you've read.

**Why 5 trials?** It's the PRD's default and enough to catch strong effects cheaply. Use `--trials 10` or more when a verdict matters.

**Are verdicts reproducible?** Agents aren't deterministic. In Phase 0, the same verdict came out of two separate 5-trial runs (see [phase0.md](phase0.md)).
