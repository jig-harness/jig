---
release: patch
---

### Fixed

- A dispatched OpenCode launch reads its usage without holding an unbounded
  unfinished output line: the collector keeps at most 1 MiB of one line and
  skips a longer one to its end, leaving the pass's usage unknown only when
  that line is a finished step, an error or an event whose type it cannot
  name. **Consumer action:** none.
- The OpenCode usage collector treats an oversized JSON event with duplicate
  top-level event types as unreadable, including duplicate fields encoded in
  its retained opening. **Consumer action:** none.
- A `Question:` in an OpenCode text event longer than 64 KiB reaches the
  dispatcher: it is read from the part of the event's text the held opening
  carries, leaving out the line the cut falls in, where the event was
  dropped as unreadable JSON before.
  **Consumer action:** none.
- An `opencode` launch refuses an OpenCode release of another major version
  than 2.x before it starts, since the provider and plugin pins it writes are
  OpenCode 2.x's. **Consumer action:** none.
- An OpenCode account's legacy `auth.json` login is chosen by provider name
  in code-unit order, so every host names the same account for the same file
  whatever its locale. **Consumer action:** none.

### Security

- Under `runtime: process`, a variable `credential_env` names never reaches a
  pass, its identity probe or its tracker probe, even one an OpenCode launch
  restores as a host anchor (`GH_CONFIG_DIR`, the `MISE_…` directories).
  **Consumer action:** none.
