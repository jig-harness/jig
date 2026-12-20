---
release: minor
---

`jig gc` and `jig budget` now run from the installed standalone harness, and the plugin's `jig` command keeps only the verbs that look after the plugin.

### Changed

- **Breaking:** `jig gc` and `jig budget` are commands of the installed standalone harness. They need no hub, plugin or network, and do not check the installed set on each start. Their options and exit codes (0, 1, 2) are unchanged. `jig gc install` schedules the installed harness program and needs an installation that verifies; `--uninstall` does not. The hidden `jig gc status` and `jig gc doctor` replace `jig status gc` and `jig doctor gc`. **Consumer action:** required at machine. A host whose collection timer an earlier plugin wrote runs `jig gc install --yes` from the installed harness once to replace it, and replaces `jig install gc`, `jig uninstall gc`, `jig receipts gc` and `jig status gc` in its runbooks. **Detect:** `text:jig install gc`, `text:jig receipts gc`, `text:jig status gc`.
- Installing a new harness release moves an installed collection job to the new program, keeping its schedule and environment. A job that cannot be rewritten is a note that names `jig gc install --yes`, never a failed install.

### Removed

- **Breaking:** The plugin's `jig` command no longer has `status`, `receipts` or `run`, component operands, `--repo` or `--env`. It keeps `install`, `uninstall`, `upgrade` and `doctor`, which put the `jig` command on the command search path, update the plugin and check the machine. No timer runs a plugin upgrade any more: `jig upgrade` by hand does it. **Consumer action:** advised at machine, instructions. Run `jig upgrade` by hand or from your own schedule, and remove `jig run`, `jig status` and component operands from runbooks. **Detect:** `text:jig run`, `text:jig upgrade --scheduled`.
