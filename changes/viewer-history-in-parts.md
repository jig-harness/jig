---
release:
  hub: patch
---

### Fixed

- **The Hub answers others while the dashboard's first Work list reads long
  histories.** After a start, or when the system had dropped the database's
  pages from memory, one statement read every confirmation of every listed item
  and held the Hub for a second or more, longer as the store grew. The list, the
  snapshot and a search now read them in parts and let other requests in
  between. The answers are the same. **Consumer action:** none.
