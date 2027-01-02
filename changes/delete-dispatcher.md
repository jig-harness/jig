---
release:
  plugin: minor
---

### Removed

- **Breaking:** The dispatcher is gone from the hosted-hub line: `jig dispatch`
  and every subcommand (the tick, `check`, `line`, `log`, `clear`, `attach`,
  `probe`, `local`, `sweeps`, `capacity`, `marker`, `result` and
  `install`), its chat helpers, and the `steward` and `capacity`
  skills. `jig` now refuses `dispatch` as an unknown command. The dispatcher
  runs from `main`'s release until the hosted hub's cutover, and the `dispatch:`
  keys in `.config/jig.yaml` stay for that release to read. A timer job an
  older release installed stays on its host, since this line has no command to
  remove it: an unpinned host's existing launcher runs the scheduled upgrade
  before the tick job, then runs the removed `dispatch` command on the new
  copy, which fails.
  `drives.ts` no longer writes a morning report, and `do-item`'s claim no
  longer takes the served-claim options (`claim --for`, `--ancestor`,
  `--blocking` and `--factory-ancestor`) or the dispatcher's pickup-claim table.
  `followup` claims and settles a merged pull request's follow-up with its own
  `followup marker claim|check|done|failed` in place of `jig dispatch marker`.
  `drive-pr`, `do-item`, `followup`, `gc`, `budget`, `audit` and `priorities`
  keep working with no dispatcher. **Consumer action:** required at machine, instructions.
  Keep dispatcher hosts pinned to `main`'s release. Before upgrading an
  unpinned host, run `jig uninstall dispatch --machine --yes` with the old
  release. In local custom follow-up commands, replace `jig dispatch marker`
  with `followup marker`; shared commands keep a dispatcher run's marker and use
  `jig dispatch result`. Remove `drives.ts --report` and served-claim
  options from runbooks.
  **Detect:** `text:jig dispatch`, `text:/jig:steward`, `text:/jig:capacity`,
  `text:drives.ts --report`, `text:claim --for`.
