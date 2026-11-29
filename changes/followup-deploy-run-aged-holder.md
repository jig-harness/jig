---
release: patch
---

### Fixed

- `followup.ts deploy-run` now verifies an apparent held deploy queue against GitHub's concurrency-group membership and queue positions before reporting it as `stuck`. A run that only resembles a holder by branch and status remains `moving`, avoiding an incorrect person-owed follow-up. It also continues past the documented `ahead_of_run` response for a job-level-only group, so it can check later workflow-level groups.
