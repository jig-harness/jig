---
release:
  hub: patch
---

### Fixed

- The Hub answers the dashboard's list several times faster when a tracker has
  thousands of issues that no agent has worked on. The first page no longer
  reads every row twice, so opening the dashboard is less likely to end in
  "Hub connection interrupted. Request timed out."
