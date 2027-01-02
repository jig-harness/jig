---
release:
  harness: patch
  hub: patch
---

### Fixed

- A follow-up that wrote to the tracker and then failed now links in Work what
  it already wrote: the issue it filed, its comment and a close. The links stay
  through later tries. Before, Work said only that the follow-up failed, and
  a person had to look for its writes before a retry.
