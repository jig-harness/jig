---
release: minor
---

`jig gc` and `jig budget` now run from the installed standalone harness, and the plugin's `jig` command keeps only the verbs that look after the plugin.

### Changed

- **Breaking:** `jig gc` and `jig budget` are commands of the installed standalone harness. They need no hub, plugin or network, and do not check the installed set on each start. Their options and exit codes (0, 1, 2) are unchanged. `jig gc install` schedules the installed harness program and needs an installation that verifies; `--uninstall` does not. The hidden `jig gc status` and `jig gc doctor` replace `jig status gc` and `jig doctor gc`. **Consumer action:** required at machine. A collection timer an earlier plugin wrote fails once the plugin updates. Installing the harness moves the timer to it; otherwise run `<program> gc install --yes`, where `<program>` is the path the harness's `jig install` prints (the plugin's own `jig` command refuses `gc`). To remove such a timer without a harness, run `systemctl --user disable --now jig-gc.timer` (systemd), `launchctl bootout gui/$(id -u)/dev.jig.gc` (launchd), or delete the `jig-gc` line with `crontab -e`. Then replace `jig install gc`, `jig uninstall gc`, `jig receipts gc` and `jig status gc` in runbooks. **Detect:** `text:jig install gc`, `text:jig receipts gc`, `text:jig status gc`.
- Installing a new harness release moves an installed collection job to the new program, keeping its schedule and environment. A job that cannot be rewritten is a note that names the command to run, never a failed install.

### Removed

- **Breaking:** The plugin's `jig` command no longer has `status`, `receipts` or `run`, component operands, `--repo` or `--env`. It keeps `install`, `uninstall`, `upgrade` and `doctor`, which put the `jig` command on the command search path, update the plugin and check the machine. No timer of Jig's runs a plugin upgrade: `jig upgrade` by hand does it. **Consumer action:** advised at machine, instructions. Run `jig upgrade` by hand or from your own schedule, and remove `jig run`, `jig status` and component operands from runbooks. **Detect:** `text:jig run`, `text:jig upgrade --scheduled`.
