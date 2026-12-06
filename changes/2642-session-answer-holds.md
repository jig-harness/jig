---
release: minor
---

### Added

- A decision a dispatched pickup pass frames can say, for each option, what
  the dispatcher does when a person chooses it: `call.options[].next` is
  `pass` (another pass carries the option out, the default), `hold` (the
  item waits untouched) or `person` (a person takes the next step). The
  pickup prompt asks passes to set it.

### Fixed

- An answer to a pickup pass's question that chooses an option marked
  `hold` or `person` now holds the item for a person, reads `held`, and
  starts no new pass until a person releases the hold; before, every answer
  released the item and a new pass started on it.
- An item with an answer of its own that no launch has taken yet now
  launches alone, never as a member of another item's batch, so its own
  launch is handed its answer instead of the batch lead's.
