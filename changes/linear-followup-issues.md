---
release:
  harness: patch
---

### Changed

- The follow-up of a merge on Linear files one issue for what the change left
  for later, in the source issue's team, in a triage or backlog state,
  unassigned and without a pickup label, and related to the source issue. The
  comment links to it, a retry finds it by a stable ID derived from the merge
  (or the merge's hidden mark for earlier filings) even when description HTML is
  stripped and recovers a missing relation without duplicating the issue. When
  Linear refuses the filing, or the merge already has an issue for other work,
  the comment lists what was left and the result says why.
