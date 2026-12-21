### Added

- A host can keep memory free: its configuration says what one agent needs and
  what must stay free. When its free memory, or what is left of its service's
  own limit, does not cover another agent, it claims nothing, Fleet Health shows
  it as limited by load, and the Hub offers the work to another host. Running
  agents are never ended for it.
