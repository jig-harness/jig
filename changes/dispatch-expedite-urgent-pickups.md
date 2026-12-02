---
release: minor
---

### Added

- `dispatch.overlap.expedite` lists the priorities whose pickups overlap
  never delays, `[urgent]` by default. Such a pickup goes to tier 1 whatever
  its overlap cost or the overlap bound, the dispatcher tries it first, and a
  serialized area no longer holds it behind an open pull request. A pickup in
  flight or planned ahead of it still holds it. The receipt marks it
  `expedited`. List `high` as well for a repository whose base-branch fixes
  are filed High. Set `[]` to weigh Urgent pickups like any other, as before.

### Fixed

- An Urgent fix to a broken base branch no longer waits behind
  lower-priority work that does not overlap. When its file was over
  `max_per_file` it used to be placed in tier 3 and promoted only after
  `bound_patience` (24 hours by default) had run, plus any wait for capacity. In a serialized area it was
  held behind an open pull request that could not merge until the fix
  landed, so neither moved without a person.
