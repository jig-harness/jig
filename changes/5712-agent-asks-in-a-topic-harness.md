---
release:
  harness: minor
---

### Added

- `jig topic write` creates a topic, takes its lead and writes its brief and
  journal. `jig topic read` finds a topic, page by page with `--after`, reads
  it back, and starts a new session with one short reply. `jig decision ask`
  asks up to five questions in one call. The key of a topic's lead stays in a
  file that only your account can open, and no command prints it.
  **Consumer action:** none.

### Changed

- `jig hub call` refuses the calls on topics and questions and names their own
  commands, because it would print the key of a topic's lead.
  **Consumer action:** none.
