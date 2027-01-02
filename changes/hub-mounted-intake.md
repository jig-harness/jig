---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The started hosted Hub now takes in signed GitHub and Linear webhooks, when
  its configuration names them in a new `sources` field. It reads each changed
  item again, scans every repository and team once an hour, and stops asking a
  source that is down or whose hourly budget is spent. Secrets and tokens come
  from files, and two webhook secrets per source can be valid at once, so one
  can be replaced without losing a delivery. The existing plugin remains the
  production Hub.
