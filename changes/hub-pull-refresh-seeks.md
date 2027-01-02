---
release:
  hub: patch
---

### Fixed

- The Hub's pages and live updates wait less while it reads pull requests from
  GitHub again. The wait grew with the number of pull requests in the repository
  and with how often a pull request had been read before. A Hub on SQLite gains
  most, above all when its store has to be read from the disk. Nothing stored
  changes.
