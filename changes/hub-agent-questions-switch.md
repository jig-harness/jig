---
release:
  hub: patch
breaks_older_readers: true
---

### Changed

- The Hub requires `"agentQuestions": true` to let verified dispatchers' agents
  ask new questions. Relay Publish continues to use `dashboardApprovalHosts`.
  Set the field before restarting an upgraded Hub to keep questions enabled,
  and remove it before rolling back to an older Hub.
