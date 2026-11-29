---
release: patch
---

### Fixed

- `followup.ts deploy-run` now reads a deploy stuck behind a run that waits on its environment's approval, or that is older than the workflow's newest runs, as `stuck`, naming that run as the holder. Before, it read such a deploy as `moving`, so the follow-up waited on it until a person was told. The command finds an older holder with bounded reads: one page each of the branch's running and waiting runs, then two counts of the runs finished since the holder started. A queue with no holder, or one where a run since the holder ended other than cancelled, still reads `moving`.
