---
release: patch
---

### Fixed

- **The review-triage ladder reads `.config/review-triage.yaml` from the pull request's base branch, never from the checkout under review.** A pull request that loosens its own ladder can no longer weaken the review of its own findings; the driver's base-branch snapshot is used when present, else the forge's branch tip is read and a retarget refused. A base branch or file that cannot be read leaves the ladder off and reports the anomaly rather than falling back to the checkout. **Consumer action:** none.
