---
release: minor
---

The scheduled jobs now run only a plugin copy that is a release.

### Changed

- Before a scheduled job (`jig gc`, the dispatcher, a woken tick) runs anything from the installed plugin copy, its launcher checks that the copy is a release: the copy's files (its git tree id, the hash git gives a folder's exact contents) must equal what the clone of the `jig` marketplace that Claude Code or Codex keeps holds in its current commit, or in a commit that records the copy's version. A marketplace pinned at a tag or following `main` keeps working. A copy that was edited after it was installed, one whose version the clone no longer records and one that cannot be checked are refused with a named reason (`modified-copy`, `no-release-record`, `unverifiable`) on the job's error output and in a `refusal.json` file beside the launcher. The scheduled upgrade checks a newly installed copy before it runs it, and the job's copy is checked again after the upgrade. `jig doctor` fails the job's launcher check while that record stands, naming the reason beside the launcher check's own result, and `jig upgrade` is the fix; the next run that passes the check clears the record. The `jig` command you run yourself is not checked. **Consumer action:** advised at machine. After the release reaches a host, run `jig doctor`; when it names a refused copy, run `jig upgrade`, or reinstall the plugin through the agent tool.
- **Breaking:** A plugin that Claude Code loads in place from a local folder no longer runs the scheduled jobs: the launcher refuses it as `loaded-in-place`. **Consumer action:** required at machine. On a host whose jobs run from a plugin loaded from a local folder, install the plugin from the `jig` marketplace channel instead (`jig upgrade`). **Detect:** `plugin-source:path`.
