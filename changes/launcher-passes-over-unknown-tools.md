---
release:
  plugin: minor
  harness: minor
---

### Fixed

- The `jig` command and the plugin's launcher run an installed
  [standalone harness](../GLOSSARY.md#standalone-harness) whose release lists
  agent tools they do not know. Before, one name beside Claude Code and Codex
  made them refuse the whole release with "is not in the form this launcher
  reads", also on a machine that uses only Claude Code. An entry under an
  unknown name is now passed over and nothing of it is used
  ([the rule](../plugin/RECORDS.md#the-standalone-harness-installation)). The
  signature, the digests and every other part are checked as before. A harness
  installed only for tools the launcher does not know is refused in one
  sentence that names them.
  **Consumer action:** required at machine. If `jig` refuses, work in a new
  directory, such as one under `/tmp`. Read `.harness.path` and
  `.tools[].id` from `${JIG_HOME:-$HOME/.jig}/harness/installation.json`. Run
  the program at that path with `upgrade --release <new release folder>`. Pass
  one `--tool <id>=<new plugin folder>,<program>` per listed tool.
  [Recovery steps](../plugin/README.md#upgrade-when-the-installed-launcher-refuses).
- The `jig` command and the plugin's launcher keep running after
  [`jig clients`](../packages/README.md#agent-clients-update-themselves)
  updated an agent program or took it back. Before, both refused the
  installation record from then on, because the harness writes the program's
  version into it as `clientVersion` and the launcher did not know that field.
  Every `jig` command stopped with "is not in the form this launcher reads",
  `jig upgrade` included. The launcher now takes that one field, in the form
  the harness writes ([the record](../plugin/RECORDS.md#the-standalone-harness-installation)).
  A damaged version and every other unknown field are still refused. Every
  harness release that has `jig clients` and lacks this change is affected,
  once `jig clients` has changed a program on that machine.
  **Consumer action:** required at machine. If `jig` refuses, run the installed
  program itself (`.harness.path` in
  `${JIG_HOME:-$HOME/.jig}/harness/installation.json`) from a new directory
  under `/tmp`: `upgrade --release <new release folder>` with one
  `--tool <id>=<new plugin folder>,<program>` per tool in the record.
  `jig clients rollback` does not help.
  [Recovery steps](../plugin/README.md#upgrade-when-the-installed-launcher-refuses).
