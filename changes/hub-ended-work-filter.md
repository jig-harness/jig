---
release:
  hub: minor
---

### Added

- The hub lists Work by a machine's day: `work.list` takes an optional `endedOn` filter (a machine and an outcome: completed, failed or aborted) and answers with the items of that machine's attempts with that outcome in the last 24 hours, open or closed, as its Last 24 hours figure counts them. The answer says how many of those attempts fall on the items listed, and that it is partial when the day holds attempts the reader may not see, without counting them. Only a reader of the whole fleet may ask it, and the hub's hello names the filter for that reader, so an older hub is recognised by its absence. The day is read by key from what the hub already keeps: nothing stored changes.
