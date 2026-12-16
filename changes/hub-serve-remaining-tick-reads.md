---
release: minor
---

Enrolled dispatchers now read parked review threads, reviewer-failure check runs and reviews, execution-plan merge proofs, and pickup-condition pull-request liveness from the hub's world-view copy without adding GitHub App permissions.

### Added

- The hub keeps diff review comments (`reviewComment:<id>`, guarded by `reviewCommentsHeld`) and each review thread's root comment id (`rootCommentId`) for active and thread-parked open pull requests, applies `pull_request_review_comment` replies and edits directly from webhooks, preserves a delivery invalidation against an overlapping read even at the same millisecond, rebuilds independent deleted-root thread groups independently, and keeps changed files (`files`) once per immutable merged pull request ([hub README](../plugin/hub/README.md)). **Consumer action:** none.
- Enrolled dispatchers read parked review threads, `review_object` reviewer-failure check runs and reviews, execution-plan linked pull-request views and merge proofs, and `pr-merged` pickup-condition liveness from the hub's copy, falling back to the forge for an incomplete reply chain, an untrusted-association non-bot comment, an over-cap reply delivery, explicit `jig:rearm` fresh checks, or whenever the copy is unavailable ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-16--remaining-app-covered-tick-reads-served-from-the-hub-v111)). **Consumer action:** none.
