---
release:
  plugin: patch
  harness: patch
---

### Fixed

- CI diagnosis preserves completed reports and honors stops and pause deadlines
  when the pass also reports a provider limit. A provider limit during backlog
  verification lets a re-armed drive verify the same head.
- Conflicting fields in an OpenCode provider response no longer turn it into
  a spent-credit stop.
