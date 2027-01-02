---
release:
  harness: minor
---

### Changed

- **Breaking:** `jig skill do-item tracker` now exits `3`, with only the reason on stderr, for the remaining GitHub CLI refusals of well-formed requests: `update` changing labels, priority, type, size or project on an issue of another repository, and boardless `transition` on an issue of another repository. These used to exit `2` with the usage text; in addition, a label-backed `type` or `size` update on another repository previously read the issue first and could return success (exit `0` as a no-op) when the issue already had that value, and is now refused before the read. In the tracker adapter API (where `facetLabels` is accepted; the CLI parser excludes `facetLabels`), GitHub `deleteComment` on another repository's issue, `updateIssue` with `facetLabels` for a facet without a label store (in the shared facet wrapper when no store is configured for that facet, and in the GitHub adapter when the facet uses a non-label store), and direct `estimateStore.input` calls with an unlisted size on Linear (public Linear CLI calls already threw `refused` via `withFacets`) now throw `TrackerRequestError("refused", ...)` instead of `"invalid"`. **Consumer action:** required at instructions. Update any runbook or script that treats exit `2` from `jig skill do-item tracker` (or `tracker.ts`) as a refusal to read exit `3` instead, including earlier tracker refusals from 0.324.0. **Detect:** `text:jig skill do-item tracker`, `text:tracker.ts create`, `text:tracker.ts update`, `text:can be changed only on issues of`.
