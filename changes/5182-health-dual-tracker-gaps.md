---
release:
  hub: patch
---

### Fixed

- When a repository reads issues from both Jira and Linear and one issue of each cannot be read, Health now names both degraded sources (`jira:<owner>/<repo>` and `linear:<owner>/<repo>`) instead of hiding one behind the other.
