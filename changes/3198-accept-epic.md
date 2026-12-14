---
release: minor
---

### Added

- `/jig:accept-epic` reviews a finished epic with fresh context against its
  designed scope and records an `ACCEPT`, `ACCEPT-WITH-FOLLOWUPS` or `REJECT`
  verdict on the epic. Its script (`skills/accept-epic/scripts/accept-epic.ts`)
  reads the epic and every child (refusing a partial list), binds the verdict
  to a child watermark, the description's hash and the fetched integration
  commit in an `epic-acceptance-meta` record, checks the epic's
  `design/plan.md` and `ROADMAP.md` entries and its operator checks, and
  refuses a verdict those facts contradict or a reviewed snapshot that went
  stale. It never closes the epic, moves a tail or files an issue.
- do-item's `epic-sweep.ts --close-accepted --epic <KEY>` closes an epic on a
  newest, unedited, write-verified clean `ACCEPT` that still matches it, and
  `--settle-followups` moves an `ACCEPT-WITH-FOLLOWUPS` verdict's person
  checks to the standing list and its ordinary tails to the backlog without
  closing the epic. Neither needs a sweep proposal: run without `--reply` to
  print the confirmation line a person posts on the epic, then again with
  the reply's link
  ([epic-sweep.md](../plugin/skills/do-item/references/epic-sweep.md)).

### Changed

- An epic sweep heading given as a bare item number (`61.`) matches that
  item's heading whatever its title.
