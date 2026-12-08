# Decisions

One line each: decision — reason — date.

- Require Node 22.18+, not 20 — Node 20 is end-of-life; same as the other projects — 2026-11-14
- Hand-written Markdown splitter, not remark — rules files use a small subset (headings, lists, paragraphs, code fences, `@imports`), and remark plus its AST tooling is ~30 packages for that; line ranges (needed to remove a rule exactly) come for free this way — 2026-11-14
- yaml 2.9.1 for probe files — the PRD specifies YAML probes; Node has no YAML parser; `yaml` has no dependencies — 2026-11-14
- Rule IDs are a hash of file and text ("R3fa2"), not positions — positions change whenever a rule is added above; with a hash, editing one rule changes only that rule's ID (A1). Numbers from `ruleproof rules` also work with --only — 2026-11-14
- Removing a list item removes everything nested under it — a nested item without its parent reads as a different rule; a rewrite (F8) replaces only the item's own lines — 2026-11-14
- Claude Code isolation: `--setting-sources project --strict-mcp-config --no-session-persistence` — verified in Phase 0: without it the user's own ~/.claude/CLAUDE.md, hooks and plugins reach the agent and contaminate every arm; `--bare` would be cleaner but needs an API key and ignores OAuth logins — 2026-11-14
- Trials run with `--dangerously-skip-permissions` inside a disposable worktree — headless runs can't answer permission prompts; the worktree is a fresh checkout outside the user's working tree, removed after each trial. Documented in the README and SECURITY.md — 2026-11-14
- `init` runs nothing; drafting probes is a separate `draft` command — A2 says init never starts agent runs; drafting costs money, so it gets its own estimate and confirmation — 2026-11-14
- Drafting and rewriting use a read-only agent (`--tools Read Glob Grep`) — it needs to look at the repository but must not change it; verified in Phase 0 that writes are refused — 2026-11-14
- No LLM-judged checkers — the PRD allows them only as a labeled fallback, off by default; four deterministic checker types (command, file, diff, gitlog) cover the common rules — 2026-11-14
- Every checker runs twice per trial; disagreement makes the trial "flaky" and the rule inconclusive — the PRD's "checker not deterministic" verdict needs a way to detect it — 2026-11-14
- One-sided Fisher exact test (with > without) — the question is whether the rule increases compliance; a two-sided test would halve the power for no benefit — 2026-11-14
- Verdict order: inconclusive, works, redundant, ignored, inconsistent — the PRD's rules overlap (5/5 vs 5/5 is both "high" and "no effect"); this order gives each case one verdict — 2026-11-14
- The no-rules arm is on by default (`--no-baseline` skips it) — the PRD lists it as an arm; it costs a third more and doesn't change verdicts, so it's optional — 2026-11-14
- `--yes` requires `--budget` — the PRD: never run before an estimate and a confirmation, or --yes with --budget — 2026-11-14
- Budget stops before a trial that would likely cross it (spent + average trial cost) — stopping only after crossing overspends by up to a trial per worker — 2026-11-14
- Costs are what the agent reports (Claude Code's `total_cost_usd`) — on a subscription login that number is notional, not billed; the report says "reported by the agent" — 2026-11-14
- Results go to `ruleproof/results/` with a `ruleproof/.gitignore` for them — the report must be easy to find; ruleproof writes only inside its own folder, and A8's check covers everything else — 2026-11-14
- Exit code 1 when any rule is ignored — S3: 1 means findings; an ignored rule is the finding a CI job would act on — 2026-11-14
- Custom agents (`--agent-cmd`, repeatable) — any headless CLI can be tested, and CI uses a scripted agent with known behavior to check A3–A9 without credentials — 2026-11-14
- Result cache keyed by the arm's rules files, probe, agent and `--version` output, not the repository's code — the spec's key; adding the code (HEAD) would invalidate the cache on every commit and make it useless in CI. `--no-cache` covers code changes. The cache is the existing results files, not a new store — 2026-12-08
- The n-th trial of a job reuses the n-th matching earlier trial — so `--trials 10` after 5 runs only 5 more; errored trials are never reused, and reused copies aren't reused again (no double counting) — 2026-12-08
- Custom agents are cached by their command line — ruleproof can't see a script's version; documented, with --no-cache — 2026-12-08
- `notrun` uses a logging stand-in first on PATH, outside the worktree — the agent's own transcript isn't in Claude Code's JSON output, and a file in the worktree would show up in the diff and hint at the test. Verified with Claude Code: it caught `git commit` in every without-arm trial. POSIX only; absolute paths bypass it — 2026-12-08
- "Lint passes" and "commit message matches" are recipes for the existing command and gitlog checkers, not new types — a new type would only rename them — 2026-12-08
- `nodeps` compares dependency names in package.json and requirements*.txt at the trial's start and end — names, not versions, so bumps pass; other ecosystems when asked — 2026-12-08
- `minimal` removes only redundant and ignored rules — the spec says "only ✅ rules", but untested, inconclusive and inconsistent rules have no evidence against them; a rule with a kept rule nested under it also stays, or removing it would remove the kept one — 2026-12-08
- `minimal` flags a probe as worse at one-sided Fisher p < 0.05 (full > minimal) — the same test as verdicts, stricter threshold because the claim is "safe to delete" — 2026-12-08
- `recheck` compares against the last run with a recorded version, samples decisive verdicts first (works, ignored, redundant), uses that run's trials per arm, and skips rules whose text or probe changed; a verdict that becomes inconclusive isn't counted as moved — 2026-12-08
- Codex and Gemini CLI adapters follow their documented headless flags but weren't run in Phase 0 — the owner's Codex login had expired and Gemini CLI needs GOOGLE_CLOUD_PROJECT; cross-agent comparison (A9) is verified with two scripted agents — 2026-11-14
