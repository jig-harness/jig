---
release:
  hub: patch
---

### Fixed

- The Hub's nightly removal of old work no longer reads every row that has to stay again at each step, on SQLite and PostgreSQL. Its steps stay short however many of those rows there are.
