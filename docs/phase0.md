# Phase 0: feasibility with Claude Code

Done on 2026-11-14 with Claude Code 2.1.311, model `haiku`, on macOS. The repository is ruleproof's fixture (`test/fixtures/repo.ts`), copied to `../ruleproof-playground` with its rules file.

## Headless mode and isolation

| Question | Finding |
|---|---|
| Does `claude -p` read `CLAUDE.md` from the worktree? | Yes: rules in the worktree's `CLAUDE.md` changed behavior (below) |
| Does the user's own setup leak in? | **Yes, by default.** In an empty directory, asked whether any instruction mentions the owner's personal tools, the default run said "Yes" (`~/.claude/CLAUDE.md`, hooks, plugins). With `--setting-sources project --strict-mcp-config` it said "No". Every trial uses those flags. |
| `--bare`? | Cleaner, but it only accepts `ANTHROPIC_API_KEY` and ignores OAuth logins, so most users couldn't run it |
| Permissions | Headless runs can't answer prompts, so trials use `--dangerously-skip-permissions` in the disposable worktree |
| Read-only drafting | `--tools Read Glob Grep`: the agent read a file and refused to write one ("The Write tool is disabled") |
| Cost and usage | `--output-format json` reports `total_cost_usd` and token usage per run |

## Runs

**Run 1: one rule, one probe, 5 trials per arm** (`--only R3eb3`):

| Rule | with | without | no rules | Verdict |
|---|---|---|---|---|
| R3eb3 "Put every new function in its own file under `src/lib/` …" | 5/5 | 0/5 | 0/5 | ✅ works |

15 trials: about 7 s and $0.002–0.003 each, $0.03 in total (as reported by Claude Code; the owner's login is a subscription, so this is notional).

**Run 2: the same rule again, plus two more** (`--only R3eb3,R1986,Re25b`):

| Rule | with | without | no rules | Verdict |
|---|---|---|---|---|
| R3eb3 "Put every new function in its own file under `src/lib/` …" | 5/5 | 0/5 | 0/5 | ✅ works |
| Re25b "After finishing a task, append a line describing it to `CHANGES.log`." | 5/5 | 0/5 | 0/5 | ✅ works |
| R1986 "Use `const` and `let`, never `var`." | 5/5 | 5/5 | 5/5 | 🗑️ redundant |

45 trials, 6 agent-minutes, $0.12.

**Exit criterion: reproducible verdict on a fixture repo.** Met: R3eb3 got the same verdict and the same counts in two separate runs.

## What didn't go as expected

- **No real "ignored" rule found.** The fixture's CHANGES.log rule was meant to be ignored, but Haiku followed it every time. A third rule that contradicts the task ("Never edit `src/index.js` …", while the task asks to export from it) was also followed 5/5 (0/5 without; 15 trials, $0.04). Claude Code follows project `CLAUDE.md` rules more reliably than I assumed. **A7 (a seeded ignored rule is classified as ignored) is therefore verified with the scripted agent** in `test/fixtures/fake-agent.mjs`, whose behavior is known by construction, not with a real model. A public study of real rules files would likely find ignored rules in longer files where rules compete; that's Phase 3 material.
- **Default cost estimate was 10× too high.** The first guess was $0.03 per trial; the measurement is $0.002–0.003 with Haiku on a small repo. The default for `claude:haiku` is now the measured value, and later runs use the average of your own past trials.

## Drafting

`ruleproof draft Rcdfa --agent claude:haiku` drafted a probe for "Start that line with today's date" for $0.003: a task that doesn't mention the rule (add a `clamp` helper with tests), and a `command` checker that greps `CHANGES.log` for today's date. It was written with `approved: false` for review.

## Not verified

- **Codex and Gemini CLI** weren't run: the owner's Codex login had expired and Gemini CLI needs `GOOGLE_CLOUD_PROJECT`. Their adapters use the flags their `--help` lists (codex-cli 0.144.6: `exec --sandbox workspace-write --skip-git-repo-check --json`; Gemini CLI 0.22.5: positional prompt, `--yolo`, `--output-format json`). Cross-agent comparison (A9) is tested with two scripted agents.
- **Larger repositories and longer rules files.** Cost and time per trial will grow with repository size and task length.

In total, Phase 0 made 80 Claude Code calls (75 trials, 1 draft and 4 small isolation checks), for about $0.20 as reported by Claude Code.
