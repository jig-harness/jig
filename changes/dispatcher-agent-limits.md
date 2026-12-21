### Fixed

- A hosted dispatcher puts each agent under its own memory, swap and task
  ceilings. An agent that exceeds its memory or task ceiling reports the limit
  that ended it and its remaining processes are cleared.
  **Consumer action:** advised at machine. Update the dispatcher and harness
  together and restart the dispatcher in its delegated Linux systemd unit.
