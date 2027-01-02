---
release:
  harness: patch
  hub: patch
---

### Fixed

- Work whose host went away is offered to another host as soon as the last
  write of the ended attempt is settled. Before, the launch of that attempt
  kept the work back, for good when its host never came back.
- A host that refuses work because its installed harness is not the one its
  configuration names, or cannot do the work, now logs the `jig upgrade` and
  `jig install` commands that put it right.
