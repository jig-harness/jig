### Added

- A Hub start logs one `hub.start-step` event for every step, with its fixed
  name and elapsed milliseconds, and one `hub.started` event with the whole
  start to `hub.listening`, whether or not a step crossed the loop-stall
  threshold.

### Changed

- A start verifies the retained chain of its recovery log once: the checkpoint
  its rehearsal verified lets the recovery after fencing read only that entry
  and the entries after it.

### Fixed

- A large Hub's start no longer reads the whole retained recovery log a second
  time in its recovery or leaves that work out of its startup timing;
  `startup.recovery` now reports its full duration.
