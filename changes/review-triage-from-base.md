---
release:
  plugin: patch
  harness: patch
---

### Fixed

- **The review-triage ladder reads `.config/review-triage.yaml` from a trusted policy branch, never from the checkout under review.** A pull request that loosens its own ladder can no longer weaken the review of its own findings. In a driver pass it reads `$DRIVE_PR_POLICY_BOUND` (the integration branch commit) for a stacked pull request, else `$DRIVE_PR_POLICY_BASE` (the base branch commit); outside a driver snapshot it reads from the forge's branch tip (the pull request's base branch when it is the default branch or requires a pull request for changes, otherwise the default branch) and refuses a retarget. Only `triage-ladder --local`, for a session that reviews no pull request (refused in a driver pass or when a pull request is found), reads the working tree; a pull request that cannot be identified, gh finding none for the branch included, or an unreadable policy branch, commit, or file leaves the ladder off and reports the anomaly rather than falling back to the checkout. **Consumer action:** none.
