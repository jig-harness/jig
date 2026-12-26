---
release: patch
---

### Fixed

- `jig doctor` now recognises Codex sandbox settings passed through
  `drive.codex_pass_args` via `-c`/`--config sandbox_mode=…` or repeated
  `--sandbox`/`-s` flags (reporting reachable places and network as warnings
  when `danger-full-access` is effective, and attributing configured
  sandboxes to `drive.codex_pass_args` rather than Codex's own
  configuration), and `--offline` help and documentation state accurately
  that Jig asks Claude Code not to connect
  ([CONFIGURATION.md](../plugin/CONFIGURATION.md#what-a-pass-can-reach-from-this-host)).
