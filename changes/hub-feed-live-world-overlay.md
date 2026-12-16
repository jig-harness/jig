---
release: minor
---

### Added

- The hub source feed (`/feed`) overlays newer webhook-updated and reconciled world facts (`world_targets` and `world_facts`) onto host projections before serving snapshots or incremental changes, so hub-backed dispatch dashboards immediately clear merged or closed pull requests from the Merge tab and reflect live head pushes, check runs, reviews, labels, draft or mergeability transitions, and Linear issue updates without waiting for a dispatcher tick, strictly obeying `feed.grants` with no live forge or tracker calls.
- `/feed` `changes` and the hub-backed dashboard's `GET /changes` support change-driven long-polling (`waitMs`) that wakes on hub `change_log` and host report advances so open dashboard tabs refresh promptly after webhooks apply. **Consumer action:** none.
