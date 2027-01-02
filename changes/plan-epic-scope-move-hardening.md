---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `/jig:plan-epic` now adopts a follow-up epic found by its move token only
  when the issue is an epic with the epic label and the description the
  planner writes, not one that merely quotes the token.
- A move's standing record and recorded destination are chosen by the newest
  trusted comment's parsed timestamp from adapter metadata, refusing
  ambiguous equal-time or untimestamped conflicts rather than guessing from
  listing order.
- `apply` marks a move record landed immediately after posting it, reads the
  epic's comments again so a destination recorded meanwhile is seen (and
  one already seen is kept if that read omits it), stops when the record no
  longer stands for the approval being applied, and reuses a trusted
  recorded destination whose opening was edited while keeping its move
  reference line (refusing instead of duplicating if the reference is gone).
- A child's claim marker is ended by a trusted `released` or `unresolved`
  outcome; a verified non-writer's claim is ignored, while a claim-shaped
  comment whose authorship cannot be verified yields `indeterminate` and
  refuses the move.
- The plan-epic move record marker is registered in the protocol as a JSON
  marker with closed schemas for its record, destination and retraction
  variants, and readers validate against that contract.
- The configuration schema validates `plan_epic.scope.follow_up_type` as
  `chosen` or a mapping (rejecting blank keys and explicit `null`), enforces
  consistent rules on field-level `one_of` unions, and the plan-epic
  documentation and glossary match the signs the planner reads. **Consumer
  action:** none.
