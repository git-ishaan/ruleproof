# Contributing to ruleproof

Thanks for helping. Small, focused pull requests are easiest to review. Probes for common rules, new checker ideas and agent adapters are the most useful contributions.

## Setup

Requires Node.js 22.18 or newer and git.

```bash
git clone https://github.com/git-ishaan/ruleproof.git
cd ruleproof
npm install                 # installs and builds
npm test                    # builds, then runs the suite with a scripted agent (no credentials, no network)
node scripts/examples.mjs   # runs every documented command against the fixture repo
```

## Project layout

```
src/parse.ts    rules-file splitter, imports, stable IDs, removing and rewriting a rule
src/probes.ts   probe files, validation, the four checkers
src/agents.ts   headless agent adapters
src/run.ts      worktrees, arms, hash checks, budget, results
src/stats.ts    Wilson intervals, Fisher's exact test, verdict rules
src/report.ts   terminal, JSON, HTML, share card, cross-agent table
src/draft.ts    read-only drafting of probes and rewrites
src/cli.ts      commands and flags
test/fixtures/  the fixture repo and the scripted agent with known behavior
```

## Guidelines

- Tests prove behavior with the scripted agent; never weaken a test or a verdict rule to make something pass.
- Real-agent claims (costs, verdicts) belong in docs/phase0.md with the date and agent version.
- New dependencies need a reason in `docs/decisions.md`.
- Commit messages are one line.
