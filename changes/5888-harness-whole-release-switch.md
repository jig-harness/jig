---
release:
  harness: minor
---

### Added

- An upgrade now brings `jig`, its plugin and the dispatcher to a machine
  together, from one signed folder. `jig upgrade --release <folder>` switches
  all three at once, and the dispatcher's configuration needs no change when it
  names the installation record (`installation`).
- `jig rollback` returns to the release that the last upgrade kept.
- A change that was cut off repairs itself. The next `jig` command, or the
  dispatcher before it starts an agent, finishes it or takes it back. A new
  release that fails its check, or is not checked within 30 minutes, gives way to
  the kept one. So an upgrade first makes sure that the release it keeps is whole.
- `jig doctor` checks the release's own plugin and dispatcher. A newer copy of the
  plugin that an agent tool loads passes as long as its skills fit this `jig`, and
  otherwise the doctor names the one command to run.

### Changed

- **Breaking:** the installation record has a new form
  ([its form](../plugin/RECORDS.md#the-standalone-harness-installation)) and a
  release folder holds the plugin and the dispatcher too. **Consumer action:**
  required at machine. This is only for a machine whose `jig` was built and
  installed from a clone: remove `~/.jig/harness/installation.json` and run
  `jig install` again. The machine stays enrolled with its hub.
- A dispatcher's configuration that names `installation` takes the program from
  the installation record. The program and digests it may also hold under
  `harness` no longer count, and the dispatcher says so when it starts. To keep
  them, leave out `installation`.
- `jig upgrade` and `jig rollback` stop before anything changes while another
  dispatcher would take over and the installed one runs or has waiting work. They
  list what waits, and name the command that stops the dispatcher.
- `jig upgrade --json` says whether a failure came before or after the switch.
  After an upgrade, Claude Code and Codex are asked to update their own copy of
  the plugin; `--no-tool-update` leaves it alone.
- `jig uninstall --machine --yes` removes the installed releases as well. It
  refuses while a program runs from one, and it can be run again after it was
  cut off.
- `jig install` and `jig upgrade` refuse when `~/.jig` or a folder above it
  belongs to another user or can be written by others. Until now the install
  succeeded, and the `jig` command then refused to start. `chmod go-w ~/.jig`
  closes the folder.

### Fixed

- Work from a hub goes on after a marketplace updated an agent tool's copy of
  the plugin. `jig` uses the plugin of its own release for it.
- An install that was killed no longer stops the next one.
- A release's folder stays while a run uses it, also after two upgrades, and goes
  away once nothing runs from it.
