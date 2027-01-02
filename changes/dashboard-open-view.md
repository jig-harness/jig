---
release:
  hub: patch
---

### Changed

- Work, Merge, item details and epic children can load as soon as the hub confirms access, while the dashboard catches up in the background. The open view shows when its rows were confirmed.
- The dashboard can accept a retry, publication approval or immediate merge from the open item during catch-up. The hub checks the evidence again before it records the request.
