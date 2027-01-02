---
release:
  harness: patch
---

### Fixed

- `jig budget` includes overnight reservations in the current day's spend and
  stage totals. Reservations left by the retired local dispatcher age out
  when a new reservation is attempted after the existing retention window.
- `jig budget` and admission find an account's open reservations through an
  index, and the report sums passes in the budget database instead of loading
  each one.
- Claude Code usage stays unknown when a transcript in the launch reports
  no request usage.
