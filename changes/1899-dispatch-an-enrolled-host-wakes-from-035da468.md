---
release: minor
---

### Added

- Enrolled dispatchers wake repositories from the hub’s change feed instead of
  asking the forge and trackers. The probe keeps reading the feed while the
  ticks it woke run. When the hub does not answer, each configured service
  probe runs again within its share of the budget, divided by the hub's last
  count of the hosts that share it.
