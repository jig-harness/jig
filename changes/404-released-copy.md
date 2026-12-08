---
release: minor
---

The scheduled jobs now run only a plugin copy that is a release.

### Changed

- Before a scheduled job (`jig gc`, the dispatcher, a woken tick) runs anything from the installed plugin copy, its launcher checks that the copy is a release: the copy's files must match a release channel commit for the copy's version in the clone of the `jig` marketplace that Claude Code or Codex keeps. A copy that was edited after it was installed, one whose version the clone does not record, and one that cannot be checked are refused with a named reason (`modified-copy`, `no-release-record`, `unverifiable`) on the job's error output and in a `refusal.json` file beside the launcher. `jig doctor` fails the job's launcher check while that record stands, naming the reason, and `jig upgrade` is the fix; the next run that passes the check clears the record. The `jig` command you run yourself is not checked.
- **Breaking:** A plugin that Claude Code loads in place from a local folder no longer runs the scheduled jobs: the launcher refuses it as `loaded-in-place`. **Consumer action:** required at machine. On a host whose jobs run from a plugin loaded from a local folder, install the plugin from the `jig` marketplace channel instead (`jig upgrade`). **Detect:** `plugin-source:path`.
