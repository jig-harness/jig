---
release:
  plugin: minor
  harness: minor
---

`jig gc` and the `priorities` skill no longer read the dispatcher's state, so the plugin's local mode runs without the dispatch library.

### Removed

- **Breaking:** `jig gc` no longer collects the `dispatch-state` kind: it does not prune the dispatcher's `state.sqlite` (the tick now cuts superseded steward digests, removes expired pickup reads, gives the freed pages back to the disk and folds the write-ahead log itself), and `jig gc install` no longer keeps a scheduled job just for it. A machine file that still lists `dispatch-state` under `gc.disabled` is read and the entry ignored. **Consumer action:** none.
- **Breaking:** The `priorities` skill's `shortlist` and `review` subcommands are gone. They read the dispatcher's ranking and progress-review records, which this release no longer reads; `validate`, `validate --local`, `weights` and `batchable` are unchanged. **Consumer action:** advised at instructions. Stop calling `priorities.ts shortlist` or `priorities.ts review` from runbooks.

### Changed

- A process-owned worktree is kept while any process in its owner record is alive, and for a day after its owner record was last written while it lists a launch whose process is not yet recorded, since a launch records its process after publishing the owner (a finished run is collectible as soon as its processes are dead). An owner record written before `pending` was kept cannot show which launch was witnessed, so it is kept for the same day after it was written and judged by its recorded processes afterwards. `jig gc` no longer consults launch rows in the dispatcher's database to decide it. Worktrees a person opened are judged as before, by their processes, uncommitted or unpushed work and pull request state.
