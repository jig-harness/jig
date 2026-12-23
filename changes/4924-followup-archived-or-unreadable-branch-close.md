---
release: patch
---

### Fixed

- `/jig:followup` now leaves for a person every item whose key the merged
  branch carries and that was completed at or after the merge, also when the
  item is archived: before, an archived item was reported read-only and
  passed over, hiding a close the tracker's integration may have made by the
  branch name. A merge or completion time that does not read as a timestamp
  now counts as unknown, so the item is left for a person instead of being
  read as completed before the merge.
