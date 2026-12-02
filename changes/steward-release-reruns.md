---
release: patch
---

### Fixed

- When the host and repository allow steward reruns, the steward can propose a
  rerun for failed release gates. The tick verifies the releasing commit and
  checks that the tag is still owed before rerunning failed jobs. The same
  once-per-run guard covers pull requests and releases, and the rerun is recorded
  on the release's tracker item.
