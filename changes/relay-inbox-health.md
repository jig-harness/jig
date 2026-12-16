---
release: minor
---

### Added

- The dispatch dashboard's Inbox view binds decision cards and confirmation
  guards to durable question IDs, option versions, target receivers,
  authenticated actors, and recorded evidence, linking directly to related
  Work items and forge or tracker targets while displaying browser send
  submission and station receipt outcomes as distinct events.
  **Consumer action:** none.
- The dispatch dashboard's Health view shows deduplicated merges, pooled
  cycle-time medians, stalled work counts, and session occupancy hours over
  selectable 7-day and 14-day windows alongside host capacity and hub health,
  excluding stale hosts from combined slot totals with explicit partial
  coverage indicators and respecting owner-scoped visibility for machine and
  fleet resources. **Consumer action:** none.

### Fixed

- Raised interactive control border contrast across Light and Dark themes in
  the dispatch dashboard to meet WCAG 2.1 AA contrast thresholds and keep
  focus rings clearly visible across Work, Merge, Inbox, and Health.
  **Consumer action:** none.
