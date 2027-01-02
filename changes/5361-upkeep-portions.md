---
release:
  hub: patch
---

### Fixed

- The Hub's upkeep of measurements takes smaller steps: a day with many merges, and evidence that has had its 28 days, no longer hold up its other requests.
- A reported charge is no longer left out of a day's spend when a report about another day arrives while the Hub counts that day.
