---
unreleased: "tests-only, no shipping product files changed"
---

### Fixed

- The forge-pacing transport test's primary and secondary reset scenarios no longer fail when the test host stalls for over a second: they run on a virtual clock, so a stall cannot expire a call's deadline before it is admitted.
