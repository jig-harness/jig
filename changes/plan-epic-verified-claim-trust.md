---
release:
  plugin: patch
  harness: patch
---

### Security

- `/jig:plan-epic` reads claim markers, claim outcomes and move-record markers
  through the tracker's verified comment facts instead of raw author
  associations: only a comment whose author the tracker verifies as a
  repository writer or the planner's own credential can end a claim or stand
  as a move record. A read-only collaborator's `OWNER`, `MEMBER` or
  `COLLABORATOR` label can no longer clear a live claim or forge a move
  destination or retraction. **Consumer action:** none.
