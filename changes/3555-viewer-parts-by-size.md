---
release:
  hub: patch
---

### Fixed

- The Hub's viewer feed cuts a large change into parts by size as well as by
  number, so a dashboard or `jig hub` client no longer gets a reply over the
  4 MiB it accepts. A single record too large for any reply is refused at the
  Hub as `payload-too-large`.
- A Hub checks its stored rows about viewers once it has started and logs the
  damaged ones as `hub.viewer-rows-damaged`, with a code, their kind and their
  number.
