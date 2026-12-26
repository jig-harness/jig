---
release: minor
---

### Changed

- **Breaking:** `jig skill do-item tracker` now exits `3`, with only the reason on stderr, for the remaining tracker refusals of well-formed requests: updating labels, priority, type, size or project, transitioning workflow state without a board, or deleting a comment on an issue of another GitHub repository, supplying exact facet labels without a label store on GitHub, and passing an unlisted size to Linear's estimate store. These used to exit `2` with the usage text. **Consumer action:** required at instructions. Update any runbook or script that treats exit `2` from `jig skill do-item tracker` (or `tracker.ts`) as a refusal to read exit `3` instead, including earlier tracker refusals from 0.324.0. **Detect:** `text:jig skill do-item tracker`, `text:tracker.ts create`, `text:tracker.ts update`, `text:can be changed only on issues of`.
- The `0.324.0` advisory for tracker refusal exit codes is replaced by the required action above. **Consumer action:** retracts 0.324.0#cf1afc07.
