# Security policy

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private vulnerability reporting: on the repository, go to **Security → Report a vulnerability**. You'll get a reply within a week.

## Scope

ruleproof runs your coding agent on tasks from probe files you approved, in disposable git worktrees under your temp folder. For Claude Code it passes `--dangerously-skip-permissions`, because headless runs can't answer prompts. The agent therefore acts without asking inside that worktree, with your login and your machine's network access. Only approve probes you've read; a probe's `setup` and `command` checker run as shell commands.

ruleproof never reads, stores or logs API keys. Agent output is saved in `ruleproof/results/<run>/logs/` on your machine.

Especially welcome: ways for a trial to modify the user's working tree or refs, for a probe file to run commands before it's approved, or for results to leak outside the repository.

## Supported versions

Security fixes are released for the latest minor version.
