---
release:
  hub: minor
---

### Added

- A Hub start logs one `hub.start-step` event for every step, with its fixed
  name and elapsed milliseconds, and one `hub.started` event with the whole
  start to `hub.listening`, whether or not a step crossed the loop-stall
  threshold. A start refused while loading its configuration also logs that
  step.

### Fixed

- `startup.recovery` reports the full duration of rehearsing and recovering
  the Hub database.
