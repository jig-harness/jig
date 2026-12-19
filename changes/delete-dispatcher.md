---
release: minor
---

### Removed

- **Breaking:** The dispatcher is gone from the hosted-hub line: `jig dispatch`
  and every subcommand (the tick, `check`, `line`, `log`, `clear`, `attach`,
  `probe`, `local`, `sweeps`, `capacity`, `marker`, `result` and
  `install`), its timer, its chat helpers, and the `steward` and `capacity`
  skills. `jig` now refuses `dispatch` as an unknown command. The dispatcher
  runs from `main`'s release until the hosted hub's cutover, and the `dispatch:`
  keys in `.config/jig.yaml` stay for that release to read.
  `drives.ts` no longer writes a morning report, and `do-item`'s claim no
  longer takes the served-claim options (`claim --for`, `--ancestor`,
  `--blocking` and `--factory-ancestor`) or the dispatcher's pickup-claim table.
  `followup` claims a merged pull request with its own `scripts/marker.ts
  claim|check|done|failed` in place of `jig dispatch marker`.
  `drive-pr`, `do-item`, `followup`, `gc`, `budget`, `audit` and `priorities`
  keep working with no dispatcher. **Consumer action:** required at machine.
  Keep every host that runs the dispatcher on `main`'s release. Before
  upgrading a host to this line, uninstall the dispatcher with the old
  release (`jig uninstall dispatch --machine --yes`) so no timer calls a
  command this line lacks.
  **Detect:** `text:jig dispatch`, `text:/jig:steward`, `text:/jig:capacity`.
