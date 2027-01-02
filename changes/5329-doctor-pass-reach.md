---
release:
  harness: minor
---

### Added

- `jig doctor` reports what the pass of a standalone drive can reach when it
  is started from the same shell: private places in the home directory, an
  address outside, and variables named like credentials. Each is reachable,
  denied, or could not be tested; a probe without an answer never counts as
  denied. It prints names and never a value, and it only warns: no exit code
  changes and no drive stops. It opens one connection to `1.1.1.1:443` and
  sends nothing; with `jig doctor --offline`, Jig opens no connection of its own
  and asks Claude Code not to. For Codex, a place or address the account can
  reach is reported as reachable by a pass only with `drive.codex_bypass: true`
  and no `drive.codex_pass_args`. With custom arguments, that reach is untested
  ([CONFIGURATION.md](../plugin/CONFIGURATION.md#what-a-pass-can-reach-from-this-host)).
  **Consumer action:** none.
