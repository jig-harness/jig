---
release: patch
---

### Fixed

- Garbage collection sets aside the loose working files and directories agents write under `.context/` in a dispatched process-runtime worktree (gate output, message drafts, closing reports), so those files no longer keep a finished worktree on disk. A decision or explainer sheet's source under `.context/decide/` or `.context/explain/` now keeps the worktree in place, beside failed filings, facet-move records and unposted scout findings. Loose `.context/` files in a process worktree are removed with it, not copied to the one-time archive first; the pinned intent chain and a red-team run are kept like those records.
