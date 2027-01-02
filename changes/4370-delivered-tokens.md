---
release:
  hub: minor
---

### Added

- Added the `health.deliveries` viewer read and a Health card for what a delivered change used in inference: for each merged pull request that an attempt of the Hub opened, its pickup, repair rounds and follow-ups, with the median and range of tokens and calls over the last 14 days and how many changes had complete counts. Only reports that name their run count; a change with an attempt that stated less is counted but left out of the figures, and a Hub that does not know the read shows no card.
