---
release: patch
---

### Fixed

- `jig doctor` now reads Codex's sandbox arguments in `drive.codex_pass_args`
  (including `-c`/`--config sandbox_mode=…` with Codex's TOML-and-fallback
  parsing) on its own, without changing drive logs, stored claim labels, or
  launch decisions: it reports reachable places and network as warnings only
  when Codex accepts the arguments and the effective sandbox is
  `danger-full-access`, attributes configured sandboxes to
  `drive.codex_pass_args` rather than Codex's own configuration, and reports
  rejected or unresolved arguments as untested with the reason. `--offline`
  help and documentation also state accurately that Jig asks Claude Code not
  to connect
  ([CONFIGURATION.md](../plugin/CONFIGURATION.md#what-a-pass-can-reach-from-this-host)).
