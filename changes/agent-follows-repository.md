---
release:
  harness: patch
---

### Changed

- An agent that works on an order of the hosted Hub is told to read the
  repository's own `AGENTS.md` (or `CLAUDE.md`) first and to follow it. An agent
  whose order changes code is also told to write tests and see them fail, to run
  the repository's quick checks and fix what its change breaks, to add a change
  note where the repository asks for one, and to report what it ran and what it
  could not run. It gets the sections of the procedure that are its part by
  path. The host's example configuration names a model, an effort and a time
  limit to start with.
