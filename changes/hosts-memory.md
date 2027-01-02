---
release:
  harness: minor
  hub: minor
---

### Added

- A host can keep memory free: its configuration says what one agent needs and
  what must stay free. When its free memory, or what is left of its service's
  own limit or of a group above it, does not cover another agent, it claims nothing, Fleet Health shows
  it as limited by load, and the Hub offers the work to another host. Running
  agents are never ended for it.
- Fleet Health carries a sign on its tab while a host is silent, and the
  host's card says since when and which results waiting for approval it holds.
  Right after a Hub restart no host counts as silent until it had time to call.
