---
release:
  hub: minor
---

### Added

- **The hosted Hub sends each pull request's change areas on its Work row.**
  For a pull whose merge readiness it reads, the Hub counts the added and
  removed lines per area of the repository's change-area catalog
  (`.config/change-areas.yaml`) at the comparison's base commit, marks the
  areas with `reviewRisk: high`, and totals the high-risk lines with each file
  counted once. The facts belong to one head; a missing or invalid catalog,
  or a file list that was not read in full, says unknown instead of zero.
  Clients ask for the field with `X-Jig-Work-Change-Areas: 1`, so older ones
  keep their rows unchanged.
