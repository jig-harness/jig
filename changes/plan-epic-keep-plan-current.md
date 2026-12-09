---
release: minor
---

`/jig:plan-epic` now keeps a plan current when the epic's shape changes, and
moves work its epic does not need to a follow-up epic once a person approves.

### Added

- A child added after the plan is placed: `init-plan` puts it in a lane of its
  own with no edge and records it in `plan.json`'s `placed`. The section and its
  block hold it as a human gate until a planning session has read it against its
  open siblings and set `assessed`. Its rule priority, and any edge a session
  gives it, wait for the approval; while they wait, `apply` still writes the
  rest and a section that leaves them out, holding every child they touch, and
  the approved run lifts the hold. `propose` and `apply` name each placed child.
- `lint` reports an open child the epic's execution plan block leaves out
  (`not-in-plan`: the dispatcher holds it until the epic is planned again), a
  block it cannot read (`plan-block-malformed`), and a not-started child the
  epic's scope may not need (`scope-candidate`).
- `plan.json`'s `moves` propose moving a not-started child to a follow-up epic
  or the backlog
  ([ADR-0031](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)).
  A move is always an approval row. `apply` checks again that the child has
  not started (state, claim, open pull request), records the move on the
  original epic, files or finds the follow-up epic, links it and the child with
  `related`, and reparents last; a rerun finishes a move and files nothing
  twice.
- New settings `plan_epic.scope.candidates`, `.destination`, `.signs` and
  `.follow_up_type` set how strictly moves are proposed; none turns off the
  approval ([CONFIGURATION.md](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md)).
- `plan-epic.ts decision` writes a dispatched pass's approval rows as one
  `parked-decision/v1` record that names the digest, so a person answers in a
  word.
- The audit scores a new M9 criterion, `epic-scope-kept`, for the rules
  ADR-0031 asks every repository to keep.

### Changed

- `apply --approve <digest>` exits `3`, writing nothing, when the plan no longer
  fits the epic because the epic moved since the proposal (it exited `2`
  before).
