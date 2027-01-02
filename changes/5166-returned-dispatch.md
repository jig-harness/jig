---
release:
  hub: patch
---

### Fixed

- An issue that a person dispatched and that has no pickup label now goes on by
  itself whenever its try comes back: after its machine went away, a request
  limit, an issue that the machine found held or closed, or a runner without
  budget or a tool. Before, only a clean shutdown of the machine did that, and
  after every other end the issue stayed in Work and nobody was told. The limits
  are those of an issue with the label, and the Inbox still tells a person when
  no try is left. After the update, open issues that were left behind this way
  are offered again; hold or stop one that should not start. Closing an issue
  ends its dispatch.
