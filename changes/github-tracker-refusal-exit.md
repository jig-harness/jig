---
release: minor
---

### Changed

- **Breaking:** `jig skill do-item tracker` now exits `3`, with only the reason on stderr, for the remaining GitHub CLI refusals of well-formed requests: `update` changing labels, priority, type, size or project on an issue of another repository, and boardless `transition` on an issue of another repository. These used to exit `2` with the usage text (and label-backed type or size updates on another repository previously read the issue before refusing). In the tracker adapter API, GitHub `deleteComment` on another repository's issue, GitHub `updateIssue` with `facetLabels` without a label store, and direct `estimateStore.input` calls with an unlisted size on Linear (public Linear CLI calls already threw `refused` via `withFacets`) now throw `TrackerRequestError("refused", ...)` instead of `"invalid"`. **Consumer action:** required at instructions. Update any runbook or script that treats exit `2` from `jig skill do-item tracker` (or `tracker.ts`) as a refusal to read exit `3` instead, including earlier tracker refusals from 0.324.0. **Detect:** `text:jig skill do-item tracker`, `text:tracker.ts create`, `text:tracker.ts update`, `text:can be changed only on issues of`.
- The `0.324.0` advisory for tracker refusal exit codes is replaced by the required action above. **Consumer action:** retracts 0.324.0#cf1afc07.
