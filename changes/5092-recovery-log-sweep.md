---
release:
  hub: patch
---

### Changed

- A Hub whose recovery log is a file starts faster, most of all when the log
  is not in the machine's file cache: each of the start's two checks now reads
  the payloads in the order in which the file stores them, instead of once
  through the file for every partition. Every entry and payload is still
  checked twice, and damage is refused with the same code and entry.
