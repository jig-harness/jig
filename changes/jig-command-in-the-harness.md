---
release:
  plugin: minor
  harness: minor
---

The `jig` command, `jig install`, `jig uninstall`, `jig upgrade` and `jig doctor` now run from the installed standalone harness, and the plugin ships no `jig` command. The standalone launcher replaces the plugin-cache launcher.

### Changed

- **Breaking:** `jig install`, `jig uninstall`, `jig upgrade` and `jig doctor` are verbs of the standalone harness, with `jig status` and `jig receipts`. `jig install --bun <absolute path>` writes the `jig` command on the command search path; every install and upgrade refreshes the collection job, that command and the Codex turn-budget hook. `jig upgrade --release <folder>` installs the signed successor of the installed set and leaves the earlier set when anything does not verify; it updates no plugin. **Consumer action:** required at machine. The old `jig` command and timer stop with this release. Once a harness release is published, [install it with `--bun`](https://github.com/jig-harness/jig/blob/main/plugin/README.md#the-jig-command), then run `jig doctor`; until then, stay on the earlier release or [remove both, with the Codex hook](https://github.com/jig-harness/jig/blob/main/plugin/README.md#the-jig-command). **Detect:** `text:jig install`, `text:jig upgrade`.
- `jig doctor` checks the harness record, each tool's program and plugin (including the copy the tool loads), Claude Code's scoped installs, Bun, the `jig` command, the collection job and the repository's configuration fit. It exits 4 when the installed set is not the tested one. **Consumer action:** advised at instructions. Replace runbook steps that read `jig doctor`'s plugin, channel or scheduled-upgrade checks. **Detect:** `text:jig doctor`.

### Removed

- **Breaking:** `jig.ts` is gone, `jig run` runs no component (it starts a skill), and the following are gone too: `jig upgrade`'s `--channel`, `--source`, `--claude`, `--codex`, `--scheduled`, `--claude-program`, `--codex-program` and `--jobs-only`, and `jig install`'s and `jig uninstall`'s components, `--repo`, `--env`, `--no-upgrade` and `install --yes`: they exit 2. **Consumer action:** required at machine, instructions. Remove them from runbooks and timers; use `jig gc --scheduled` for what the timer runs. **Detect:** `text:jig run`, `text:jig upgrade --scheduled`, `text:--no-upgrade`.
- **Breaking:** The user file's `upgrade:` section and automatic plugin updates. Scheduled upgrades resume only through the signed successor sequence. **Consumer action:** advised at machine, configuration. Delete the `upgrade:` section from `~/.jig/jig.yaml` and any timer that runs `jig upgrade --scheduled`. **Detect:** `text:jig upgrade --scheduled`.
