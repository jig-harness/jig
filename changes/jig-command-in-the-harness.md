---
release: minor
---

The `jig` command, `jig install`, `jig uninstall`, `jig upgrade` and `jig doctor` now run from the installed standalone harness, and the plugin ships no `jig` command.

### Changed

- **Breaking:** `jig install`, `jig uninstall`, `jig upgrade` and `jig doctor` are verbs of the standalone harness, with `jig status` and `jig receipts`. `jig install --bun <absolute path>` writes the `jig` command on the command search path; every install and upgrade refreshes the collection job, that command and the Codex turn-budget hook. `jig upgrade --release <folder>` installs the signed successor of the installed set and leaves the earlier set when anything does not verify. **Consumer action:** required at machine. Install the harness with `--bun`, then run `jig doctor`: the old `jig` command stops until you do. **Detect:** `file:**/.local/bin/jig`.
- `jig doctor` checks the harness record, each tool's program and plugin (including the copy the tool loads), Claude Code's scoped installs, Bun, the `jig` command, the collection job and the repository's configuration fit. It exits 4 when the installed set is not the tested one. **Consumer action:** advised at instructions. Replace runbook steps that read `jig doctor`'s plugin, channel or scheduled-upgrade checks. **Detect:** `text:jig doctor`.

### Removed

- **Breaking:** The plugin no longer has `jig.ts`, `jig run`, `jig gc status` or `jig gc doctor`, nor the options `--channel`, `--source`, `--claude`, `--codex`, `--scheduled`, `--claude-program`, `--codex-program`, `--jobs-only` and `install --no-upgrade`: they exit 2. **Consumer action:** required at machine, instructions. Remove them from runbooks and timers; use `jig gc --scheduled` for what the timer runs. **Detect:** `text:jig run`, `text:jig upgrade --scheduled`, `text:--no-upgrade`.
- **Breaking:** The user file's `upgrade:` section and automatic plugin updates. Scheduled upgrades resume only through the signed successor sequence. **Consumer action:** advised at machine, configuration. Delete the `upgrade:` section from `~/.jig/jig.yaml` and any timer that runs `jig upgrade --scheduled`. **Detect:** `text:jig upgrade --scheduled`.
