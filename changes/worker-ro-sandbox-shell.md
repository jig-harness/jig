---
release: minor
---

### Changed

- `jig worker --mode ro` on a harness with its own read-only sandbox now
  gives the worker a shell, so a scout can answer history questions with
  `git log`, `git blame` and `rg`. Codex is that harness today: its worker
  runs in `--sandbox read-only` and is told it may run read commands. Claude
  Code and OpenCode keep the read-only tool list (`Read`, `Grep`, `Glob`).
  The clean-tree check still fails any read-only run that changed a tracked
  or non-ignored untracked file; gitignored caches stay ignored, as they do
  for every other mode.
  A harness declares the sandbox through its new `readOnlySandbox`
  capability, and only one whose worker command Jig starts in that sandbox
  is given the shell.

### Fixed

- A read-only Codex worker's shell no longer inherits the worker's
  environment, which could carry a provider credential: it gets only Codex's
  core variables (`HOME`, `PATH`, the user's and temporary directory's
  names). The shell policy's whitelist is that same set, so a value the
  account's own Codex configuration adds to its shell policy is refused too.
  Files the user can read stay readable to it, as they are to a `Read` tool.
