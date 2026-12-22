---
release: patch
---

### Fixed

- **The review-triage ladder reads `.config/review-triage.yaml` from a trusted policy branch, never from the checkout under review.** A pull request that loosens its own ladder can no longer weaken the review of its own findings. In a driver pass it reads `$DRIVE_PR_POLICY_BOUND` (the integration branch commit) for a stacked pull request, else `$DRIVE_PR_POLICY_BASE` (the base branch commit); outside a driver snapshot it reads from the forge's branch tip (the pull request's base branch when it is the default branch or requires a pull request for changes, otherwise the default branch) and refuses a retarget. Only a confirmed no-PR branch reads the working tree; an unreadable pull request lookup, policy branch, commit, or file leaves the ladder off and reports the anomaly rather than falling back to the checkout. **Consumer action:** none.
