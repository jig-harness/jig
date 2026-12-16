---
release: minor
---

### Added

- The dispatcher's line tells infrastructure anomalies apart from a
  person's decisions: every need in the snapshot (the dashboard's
  `GET /state` and `jig dispatch line --json`) carries a `category`,
  `anomaly` or `decision`, and an anomaly a `signature` naming its
  mechanical root, such as a stage's launch that crashed within a minute
  (`followup-rapid-exit`), a reviewer that failed (`reviewer-failed`) or a
  drive's re-arm that ended without moving its ledger. A need that asks a
  question or carries a decision a pass framed stays a decision.
- Anomalies of one repository that share a cause, a stage and a signature
  fold into one incident card listing the count, every target and when the
  first and the last began, instead of one card per pull request.
- Where reflection is on, the reflection route records each incident that
  folds at least 2 needs, and each terminal signature on its first
  occurrence, as one `dispatch-anomaly-<signature>` finding per repository,
  stage and signature per week, so `review-reflections` can escalate a
  recurring dispatcher or host fault into a tracked issue.
