---
release: patch
---

### Fixed

- `jig doctor` now classifies Codex's sandbox settings directly in the doctor
  without changing drive logs, stored claim labels, or launch decisions: it
  warns for reachable places and network (saying you asked for full access,
  without checking whether Codex accepts the whole command line) when
  `drive.codex_bypass` is `true` or `drive.codex_pass_args` gives an explicit
  `--sandbox danger-full-access` / `-s danger-full-access` once with no other
  sandbox flag; otherwise, any sandbox flag (`--sandbox`, `-s`,
  `--approve-for-me`, `--not-so-yolo`, `--full-auto`), permission profile
  (`--profile`, `-p`), or config override (`--config`, `-c`) in
  `drive.codex_pass_args` reports "could not be tested" naming the argument
  (never its value) because your own arguments decide and Jig does not read
  them, and with none of those Codex's own configuration decides as before.
  `--offline` help and documentation also state accurately that Jig asks
  Claude Code not to connect
  ([CONFIGURATION.md](../plugin/CONFIGURATION.md#what-a-pass-can-reach-from-this-host)).
