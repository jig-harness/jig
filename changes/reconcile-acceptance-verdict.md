---
release: minor
---

An epic whose sub-issues are all finished now closes only on a clean acceptance verdict.

### Changed

- The parent-status decision (`reconcile_parent_status.ts`) reads an epic's
  acceptance before it proposes `done`. A clean `ACCEPT`, or a recorded
  waiver where no review judged the epic, allows the move, still capped by
  `manual-ops` and `do_item.post_merge_state`. A newest `REJECT` or invalid
  verdict, and an epic with no verdict and no waiver, return the new
  `acceptance_required` verdict, which names `/jig:accept-epic` and leaves the
  epic open; a waiver never overrides a `REJECT` or an invalid verdict.
  Comments that could not be read keep the epic open too, and the reason says
  to read them again. An
  `ACCEPT-WITH-FOLLOWUPS` returns the new `followups_required` verdict, which
  names `epic-sweep.ts --settle-followups` and a fresh `/jig:accept-epic`.
  Ordinary parents keep their rules; where the supplied answers do not say
  whether the parent is an epic (the native transport), the script reads it
  from the parent's labels and native type, and holds the parent open when
  epics are told by type and no type was read. The tails' reason now names
  `/jig:accept-epic` instead of a skill that does not exist.
  **Consumer action:** advised at instructions. Close an epic through
  `epic-sweep.ts --close-accepted`, not `tracker.ts transition <EPIC> done`,
  and read its comments into the reconciler's input as `/jig:do-item` Step 5a
  describes. **Detect:** `text:reconcile_parent_status`.
- The sweep's `--accept` closes only an epic no review judged. Close one with
  an `ACCEPT` verdict through `--close-accepted`, and settle an
  `ACCEPT-WITH-FOLLOWUPS` with `--settle-followups` first.
- `list_comments.ts` takes `--verified` and prints the tracker port's
  write-verified comment facts (author trust, edit time, link), the form the
  reconciler reads an epic's verdict and waiver from. The default output is
  unchanged.
- `/jig:do-item` Step 5a and `/jig:followup` close an epic only through
  `epic-sweep.ts --close-accepted` on a person's confirmation, or the sweep's
  `--accept` for a recorded waiver. On the native transport, which supplies no
  verified comments, an epic stays open.
