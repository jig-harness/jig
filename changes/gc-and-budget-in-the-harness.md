---
release:
  plugin: minor
  harness: minor
---

`jig gc` and `jig budget` now run from the installed standalone harness, not the plugin.

### Changed

- **Breaking:** `jig gc` and `jig budget` are commands of the installed standalone harness. They need no hub, plugin or network, and do not check the installed set on each start. Their options and exit codes (0, 1, 2) are unchanged. `jig gc install` schedules the installed harness program and needs an installation that verifies; `--uninstall` does not. `jig status`, `jig receipts` and `jig doctor` read the collection job from the same harness. **Consumer action:** required at machine. Once a harness release is published, install it, which moves a collection timer an earlier plugin wrote (it fails until then); without a harness, [remove the timer](https://github.com/jig-harness/jig/blob/main/plugin/README.md#the-jig-command). Run them as `jig gc` and `jig budget`, and replace `jig install gc` in runbooks. **Detect:** `text:jig install gc`.
- Installing a new harness release moves an installed collection job to the new program, keeping its schedule and environment. A job that cannot be rewritten is a note that names the command to run, never a failed install.
