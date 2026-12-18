---
release: minor
---

`jig gc` and the `priorities` skill no longer read the dispatcher's state, so the plugin's local mode runs without the dispatch library.

### Removed

- **Breaking:** `jig gc` no longer collects the `dispatch-state` kind: it does not compact or prune the dispatcher's `state.sqlite`, and `jig gc install` no longer keeps a scheduled job just for it. A machine file that still lists `dispatch-state` under `gc.disabled` or `gc.kinds` is read and the entry ignored. **Consumer action:** none.
- **Breaking:** The `priorities` skill's `shortlist` and `review` subcommands are gone. They read the dispatcher's ranking and progress-review records, which this release no longer reads; `validate`, `validate --local`, `weights` and `batchable` are unchanged. **Consumer action:** advised at instructions. Stop calling `priorities.ts shortlist` or `priorities.ts review` from runbooks.

### Changed

- A process-owned worktree is kept while any process in its owner record is alive; `jig gc` no longer consults launch rows in the dispatcher's database to decide it. Worktrees a person opened are judged as before, by their processes, uncommitted or unpushed work and pull request state.
