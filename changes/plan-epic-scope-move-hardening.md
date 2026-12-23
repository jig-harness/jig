---
release: patch
---

### Fixed

- `/jig:plan-epic` now adopts a follow-up epic found by its move token only
  when the issue is an epic with the epic label and the description the
  planner writes, not one that merely quotes the token.
- A move's standing record and recorded destination are chosen by the newest
  trusted comment's time, so a tracker listing comments in another order no
  longer misreads a withdrawn record or picks an older destination.
- `apply` reads the epic's comments again after posting a move record, so a
  destination marker recorded meanwhile is seen.
- A child's live claim marker counts only from the planner's credential or a
  trusted author, so an untrusted comment can neither release a claim nor hold
  a child indefinitely.
- The plan-epic move record marker is registered in the protocol as a JSON
  marker with its own schema.
- The configuration schema validates `plan_epic.scope.follow_up_type` as
  `chosen` or a mapping, and the plan-epic documentation matches the signs
  the planner reads. **Consumer action:** none.
