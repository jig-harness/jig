---
release:
  hub: patch
---

### Fixed

- Work now orders multiple merges for one issue by settlement time and numeric
  pull request number instead of text, names any merge whose follow-up is still
  due before finished merges, matches what the hub answers to **Resume the
  rest**, and stops promising a pickup-label start once a handed-over pull
  request blocks automatic pickup.
