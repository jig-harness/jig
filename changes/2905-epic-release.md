---
release: minor
---

### Changed

- Dispatch: an epic assigned to a served person or to the factory identity
  is released for work when its own state is one `do_item.claim_from`
  allows, or `in_progress`. Its not-started children (triage, backlog or
  unstarted) are then eligible as if they were in the epic's start state,
  so moving the epic to an allowed state starts its children without moving
  each one; a child epic released this way releases its own children. The
  release only adds eligibility: a child in the `blocked` state or any
  started or closed state, or in a status that maps to no canonical state
  (a parking status, at any level of the ancestry), a person's hold, its
  blockers, its repository label and the epic's execution plan apply as
  before. The launch recheck
  and the served claim (`claim --for`, `claim --factory-ancestor`) read the
  live ancestry and apply the same rule; a child no released epic covers
  keeps the `claim_from` refusal. `/jig:audit`'s served-states warning says
  so.
