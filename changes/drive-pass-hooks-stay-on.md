---
release:
  harness: minor
---

### Fixed

- A Claude Code drive pass now keeps its turn-budget guard to its end, also when a settings file turns hooks off while the pass runs. The driver gives each pass `disableAllHooks: false` in its own `--settings`, with `CLAUDE_CODE_SIMPLE` and `CLAUDE_CODE_SAFE_MODE` set to `0`; settings of your own that you pass stay in force beside them. Switching hooks off in a file no longer reaches a running pass; stop the drive instead. If you switch hooks off only in a script around Claude Code, by one of those variables or a config folder of its own, a pass now runs them all the same, the pull request's own included. As before, a pass does not start while your settings or the checkout's turn hooks off (`disableAllHooks: false` in your own `--settings` overrules the checkout's), and other changes of settings count at once. An organization's managed settings still decide over the pass. Sessions you start yourself do not change. **Consumer action:** required at machine, instructions. Where a runbook switches hooks off in a settings file to reach a running drive pass, stop the drive instead. Where only a script around Claude Code switches hooks off, do not count on it for a pass. **Detect:** `text:disableAllHooks`, `text:CLAUDE_CODE_SIMPLE`, `text:CLAUDE_CODE_SAFE_MODE`.
