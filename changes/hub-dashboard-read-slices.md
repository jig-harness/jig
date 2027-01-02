---
release:
  hub: patch
---

### Fixed

- The Hub can serve host requests and webhooks between slices of a large Merge, filtered Work, Inbox, or snapshot read and while processing a backlog of connector updates.
- When many dashboards ask at once, the Hub answers them in arrival order, so they no longer all miss their deadline together, and its database log stays small.
