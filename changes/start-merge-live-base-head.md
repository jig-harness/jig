---
release: patch
---

### Fixed

- A drive's base-sync or conflict round inside a guarded pass no longer
  refuses to merge a freshly fetched base branch while other pull requests
  have merged into it: `resolve-conflicts`' `start-merge.ts` now checks the
  fetched `<remote>/<base>` against the base branch's live head on the forge,
  not the pull request's recorded base commit, which lags that head. It
  falls back to the recorded commit only when the forge names no base ref,
  and refuses an answer that leaves the base ref out.
