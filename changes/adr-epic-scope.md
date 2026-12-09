---
release: patch
---

### Changed

- [M9](../modules/M9-tasks-memory/README.md#an-epic-closes-on-an-accepted-verdict)
  extends its rule for review findings to all work found while an epic is
  under way. That work stays in the epic only when the epic's designed scope
  needs it, and scope never grows silently. A child the epic does not need,
  if it has not started yet, moves to a *follow-up epic* linked by a
  `related` relation, once a person approves the move. The epic planner will
  read how strictly to propose moves from the repository's own settings.
  The decision is recorded in ADR-0031, and the glossary defines *follow-up
  epic*.

- The audit's M9 closure criterion also credits the documented practice for
  work found while an epic is under way: a person sees how it joins, a move
  is approved and recorded on the original epic.
