---
release: patch
---

### Fixed

- `drive-pr`, `jig send`, `jig ask` and `dispatch`: compare decision keys and
  parked review thread identifiers case-sensitively when reading `answer <key>:`
  and `note <key>:` lines, selecting a station decision, deduplicating thread
  entries, filtering retained answers and checking the dispatcher's own sent
  answer record. Two parked review threads whose GitHub node identifiers differ
  only in letter case no longer collide and mark each other's answers stale,
  while the `answer`/`note` keyword, option names, free answer text and
  hexadecimal decision digests remain case-insensitive.
  An answer line whose key differs from the parked key only in letter case no
  longer settles that park, and `jig ask --thread` still lists it as an entry.
