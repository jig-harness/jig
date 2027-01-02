---
release:
  hub: patch
breaks_older_readers: true
---

### Fixed

- Hub usage and reported-spend totals no longer count a run or a claim twice when its parent run, child run or another claim of the same charge arrives after the first was trimmed. The hub keeps the lineage of trimmed runs and claims and withdraws the old day's total instead; days trimmed before this release are withdrawn once. Moving the charges of merged work to the period of its merge is bounded per step. The hub's database moves to schema 10.
