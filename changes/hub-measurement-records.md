---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The hosted Hub keeps the facts that a later comparison of delivery, review,
  checks and cost needs: single facts for 28 days, daily totals for 400 days
  and monthly totals for 24 months. A charge or a receipt that is reported
  again counts once, and a figure that nobody stated shows as absent, not as
  zero. Totals never include or hint at work outside a reader's grant, also
  after a backup is restored. No view shows these totals yet. See
  [Measurements](../packages/hub/README.md#measurements).
