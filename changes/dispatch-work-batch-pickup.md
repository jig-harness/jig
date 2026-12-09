---
release: minor
---

Dispatcher work-batch grouping now runs after enforced priority filtering and ranking, keeps batches within one priority lane, and uses footprint readings to avoid in-flight overlap poisoning and prefer co-overlapping or same-epic siblings.

### Changed

- Dispatcher `work-batch` grouping now reads each candidate's observed footprint against work already in flight: candidates are grouped only with siblings in the same in-flight compatibility bucket (clean, overlapping, over-bound, or unknown) so an overlapping or unknown-footprint item does not drag a clean batch down an overlap tier or into a serialized hold. When an area holds more fitting items than fit in the point budget or item limit, siblings after the group's lead are preferred by shared file, then shared directory, then the lead's epic, breaking ties by priority order. **Consumer action:** none.

### Fixed

- Under `priorities.enforce`, the dispatcher now defers `work-batch` grouping until after paused and blocked items are withheld and active pickups are ranked, and scopes each batch to one priority lane. A paused batch lead no longer holds back active siblings, and a batch no longer pulls items from another lane or unallocated work ahead of higher-ranked starts (any pre-batched input passed to `enforcePickupOrder` is likewise promoted and split by lane). **Consumer action:** none.
- A relaunch pickup never joins or leads a new work batch, so a resumed pickup's session keeps the scope and answer meant for its own item rather than sharing a sibling's. **Consumer action:** none.
