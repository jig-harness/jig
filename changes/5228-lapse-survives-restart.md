---
release:
  harness: patch
---

### Fixed

- A dispatcher that is killed just after an attempt's lease lapsed no longer
  tells the Hub, after its restart, that the machine refused the work. It saves
  the lapse before it waits for the Hub, so the Hub records the lapse and offers
  the work again.
