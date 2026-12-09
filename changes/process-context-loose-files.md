---
release: patch
---

### Fixed

- Garbage collection sets aside the loose working files and directories agents write under `.context/` in a dispatched process-runtime worktree (gate output, message drafts, closing reports), so those files no longer keep a finished worktree on disk. A decision sheet's source under `.context/decide/` now keeps the worktree in place, beside failed filings, facet-move records and unposted scout findings.
