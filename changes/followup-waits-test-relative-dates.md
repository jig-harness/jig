---
release: patch
---

### Fixed

- The dispatcher's test of a follow-up that ended on a rate-limit question
  now dates its launch record relative to the day it runs. Its fixed date
  would have left the dispatcher's 30-day launch-record retention window on
  2026-11-30 and failed the release checks.
