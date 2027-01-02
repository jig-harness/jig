---
release:
  harness: patch
---

### Fixed

- A route reason and a driver log's `pass model:` line now name the
  configured key that supplied a routing model, as written (including a
  legacy `execution` or `strategic` key and a `drive` stage row), or the
  runtime default (`the default for codex`), rather than the parsed cell's
  canonical field. **Consumer action:** none.
