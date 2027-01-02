---
release:
  plugin: patch
---

### Fixed

- Claude Code now starts the plugin's turn-budget guard in the plugin's folder instead of the folder your session works in, so that repository's `bunfig.toml` and `.env` no longer apply to the guard, in a drive pass or in a session of your own. **Consumer action:** advised at machine. If a repository's `.env` sets `JIG_TURN_BUDGET` or another of the guard's variables, set it in your environment or in the `env` block of your Claude Code settings instead. Give `JIG_TURN_BUDGET_STATE_DIR`, where you set it, as an absolute path: a relative one now starts at the plugin's folder.
