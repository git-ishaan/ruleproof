# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-08

### Added

- `ruleproof init`: splits a rules file (headings, nested bullets, numbered items, paragraphs, `@path` imports) into rules with stable IDs, and writes a probe skeleton per rule. Runs nothing.
- `ruleproof draft`: a read-only agent drafts probes (task plus deterministic checker), left unapproved for review.
- Checkers: command exit code, file globs, regex over added lines, commit subjects. Each runs twice per trial; disagreement makes the result inconclusive.
- `ruleproof run`: with, without and no-rules arms, N trials each in disposable git worktrees, the rules variant verified by hash; Claude Code isolated from the user's own settings.
- Verdicts (works, redundant, ignored, inconsistent, inconclusive) with raw counts, 95% Wilson intervals and a one-sided Fisher test; low-confidence labels under 10 trials.
- Cost estimate before every run, confirmation or `--yes` with `--budget`, dollar and time budgets that stop cleanly with a partial report.
- Reports: terminal, JSON, a sortable HTML page and a share card.
- Cross-agent runs (`--agent claude,codex`, or repeated `--agent-cmd`) with a comparison table.
- `ruleproof rewrite`: tests rewrites of an ignored rule against the original and against no rule.
- Result cache: trials are keyed by the arm's rules files, the probe, the agent and its version; later runs reuse matching trials (`--no-cache` to run them again).
- Checkers `untouched` (files left alone), `notrun` (a program the agent never ran) and `nodeps` (no new dependency in `package.json` or `requirements*.txt`), and ready-made checkers for common rules in the guide.
- `ruleproof minimal`: a rules file without the redundant and ignored rules, confirmed by running every probe with the full and the minimal file.
- `ruleproof recheck`: after the agent's version changes, reruns a sample of probes and reports verdicts that moved.
- The agent's CLI version and the model it reported are recorded with every run.
