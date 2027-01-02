---
release:
  plugin: minor
  harness: minor
---

The planning, audit and authoring skills run their scripts from the installed standalone harness. Their texts, references, criteria and templates stay in the plugin.

### Changed

- **Breaking:** The scripts of `audit`, `priorities`, `plan-epic`, `file-issue`, `work-batch`, `accept-epic`, `decide`, `adr`, `docs`, `explain`, `code-stats`, `descar`, `design-brief-builder`, `red-team`, `jig` and `orchestrate` are no longer files of the plugin. The [standalone harness](../GLOSSARY.md#standalone-harness) holds them and runs each as its command `skill <skill> <script>`, with the same arguments, output and exit codes. Without an installed and verified harness these skills run nothing and say how to install it (exit 4). No release of it is published yet. **Consumer action:** required at machine, instructions. [Build and install the standalone harness](../packages/README.md#the-standalone-harness) on each machine that runs these skills. In hooks and runbooks, run the script [through the plugin's launcher](../plugin/README.md#the-standalone-harness). In CI, run or vendor its source from `packages/harness/src/skills/` in a pinned Jig checkout. **Detect:** `text:skills/audit/scripts/`, `text:skills/priorities/scripts/`, `text:skills/plan-epic/scripts/`, `text:skills/file-issue/scripts/`, `text:skills/work-batch/scripts/`, `text:skills/accept-epic/scripts/`, `text:skills/decide/scripts/`, `text:skills/adr/scripts/`, `text:skills/docs/scripts/`, `text:skills/explain/scripts/`, `text:skills/code-stats/scripts/`, `text:skills/descar/scripts/`, `text:skills/design-brief-builder/scripts/`, `text:skills/red-team/scripts/`, `text:skills/jig/scripts/`, `text:skills/orchestrate/scripts/`.
- **Breaking:** Before each issue, comment, label or other write that one of these scripts publishes, the harness proves again, on fresh reads, that no hub manages the target, and refuses with `authority-unverified` when it cannot. Issue trackers other than GitHub Issues have no such proof yet, so `plan-epic`, `file-issue` and `accept-epic` do not write to Linear or Jira through their scripts. Reading and proposing work as before. **Consumer action:** required at machine. State in `~/.jig/harness/registries.json` where each owner's registry is, or that the owner has none ([what counts as proof](../packages/README.md#without-a-hub)).
- `jig run` of the harness starts these skills too, after the same proof it makes for `do-item`.
- The audit recognises a scheduled issue-field sweep that runs `skill file-issue check-fields` through the harness's launcher, beside the direct script.
- `jig doctor` runs its configuration-fit check in the standalone harness. It skips the check where none is installed, and fails it where the installed one is refused.
