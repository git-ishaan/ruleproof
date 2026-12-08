# ruleproof

**Prove which lines of your CLAUDE.md or AGENTS.md actually change what your coding agent does, with controlled experiments and honest statistics.**

```
ruleproof · CLAUDE.md · 5 rules (3 tested) · claude:haiku · 5 trials per arm

  ✅ Works          2   R3eb3 "Put every new function in its own file under …"   with: 5/5  without: 0/5  no rules: 0/5
                       Re25b "After finishing a task, append a line describ…"   with: 5/5  without: 0/5  no rules: 0/5
  🗑️ Redundant      1   R1986 "Use const and let, never var."                    with: 5/5  without: 5/5  no rules: 5/5

  Rules-file cost: ≈79 tokens per turn · removing redundant rules saves ≈10
  Low confidence: under 10 trials per arm. 95% intervals are wide; --trials 10 or more narrows them.
  45/45 trials · 6 agent-minutes · $0.12 reported by the agent
```

<sub>Real output from Claude Code (Haiku) on the fixture repo in Phase 0; see [docs/phase0.md](docs/phase0.md).</sub>

```bash
npm install -g ruleproof     # Node 22.18+; or run it once with: npx ruleproof init
ruleproof init
```

## What it shows you

- **Which rules work:** the agent follows them with the rule and not without it.
- **Which rules are redundant:** the agent does it anyway, so the rule costs tokens on every turn for nothing.
- **Which rules are ignored**, even when they're in the file, and rewrites that might fix them (`ruleproof rewrite`).
- **Raw counts, 95% intervals and a p-value** for every verdict, labeled low-confidence when the sample is small.
- **The same rules across agents:** Claude Code, Codex, Gemini CLI, or any CLI, side by side.
- **A smaller rules file that still works:** `ruleproof minimal` drops the redundant and ignored rules, then runs every probe again to confirm nothing changed.
- **What a model update changed:** `ruleproof recheck` reruns a sample of probes after your agent's version changes and lists the verdicts that moved.

## Privacy

Everything runs on your machine, with your agent and your login. ruleproof sends nothing anywhere. Your agent talks to its own provider as usual. API keys are never read, stored or logged. Results stay in `ruleproof/results/`, which is gitignored. The share card holds counts only: no rule text, no repository name.

## Supported inputs

| | |
|---|---|
| Rules files | `CLAUDE.md`, `.claude/CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, or any Markdown file; `@path` imports are followed |
| Agents | Claude Code (`claude -p`), Codex (`codex exec`), Gemini CLI, or any headless CLI via `--agent-cmd`. Codex and Gemini haven't had a live run yet ([details](docs/guide.md#6-agents)) |
| Platforms | macOS, Linux, Windows; Node.js 22.18+ and git |

## Configuration

There's no config file. Each rule gets a probe in `ruleproof/probes/<id>.yml`: a small task where the rule matters, plus a deterministic checker.

```yaml
rule: R3eb3
approved: true
task: Add a function multiply(a, b) that returns the product, and export it from src/index.js.
checker:
  type: file                # or: command, diff, gitlog, untouched, notrun, nodeps
  exists: "src/lib/multiply.js"
```

`ruleproof draft` asks your agent (read-only) to draft probes; you review and approve them. Common flags: `--agent claude:haiku` or `--agent claude,codex`, `--trials 10`, `--budget 5usd` or `--budget 30m`, `--only R3eb3`, `--jobs 2`, `--no-baseline`, `--no-cache`, `--json`.

ruleproof never spends without first showing a plan and an estimate and getting a yes, or `--yes` together with a `--budget`. A budget stops the run cleanly and still writes the report. The [usage guide](docs/guide.md) covers everything.

## How it works

1. **Split:** the rules file becomes individual rules with stable IDs (a hash of the text).
2. **Ablate:** each probe runs with all rules, all rules minus this one, and no rules, 5 times each, every time in a fresh git worktree. The rules file is hashed before the agent starts, so each arm is exactly what it claims to be. Your personal agent settings are kept out.
3. **Judge:** works if the rule adds 40+ points with Fisher p < 0.1; redundant if it's 80%+ either way; ignored if 40% or less even with it; otherwise inconsistent. A checker that disagrees with itself makes the result inconclusive.
4. **Reuse:** a trial that already ran with the same rules files, probe, agent and agent version isn't run again, so after editing one rule only that rule's trials cost anything.

## Compared with alternatives

| Tool | What it does | Difference |
|---|---|---|
| [vigiles](https://www.npmjs.com/package/vigiles) | Lints, tests and evaluates agent harness files | The strongest tool in this space. ruleproof focuses on per-rule ablation with statistics, redundancy detection, cost, and cross-agent comparison; the two can complement each other |
| [harness-eval](https://pypi.org/project/harness-eval/7.7.2/) | 92 deterministic lint rules | Static linting; no behavioral experiments |
| [roast-my-agents-md](https://skills.sh/vltansky/skills/roast-my-agents-md) | An agent skill that critiques rules files | An opinion, not a measurement |
| [Axiomarium](https://www.nuget.org/packages/Axiomarium) | Shows which instructions agents load | Which rules load, not whether they change behavior |

ruleproof isn't a linter. Use the tools above for that.

## Contributing

Probes for common rules and new agent adapters are the most useful contributions. See [CONTRIBUTING.md](CONTRIBUTING.md). [Decisions](docs/decisions.md) · [Phase 0](docs/phase0.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md). MIT licensed.
