---
release:
  plugin: minor
---

### Removed

- **Breaking:** The Jig Protocol no longer carries the chapters and values that
  only the dispatcher and the steward wrote: `steward-records.md` and the
  launch claim in `forge-claims.md` are gone; `followup-claim.md` (the follow-up
  claim and its result) stays at version 1, written now by the follow-up skill's
  `followup marker` instead of `jig dispatch marker`, and `comment-markers.md` (now
  version 6) no longer lists the re-arm request, delegated-merge and steward
  settlement markers or the re-arm request schema. A program that reads these
  records reads the frozen release on `main`. **Consumer action:** none.
