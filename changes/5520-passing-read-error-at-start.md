---
release:
  hub: patch
---

### Fixed

- **A refusal that one failed read of the disk can cause now says so
  (jig#5520).** SQLite reports most such reads exactly like a damaged file, so a
  Hub start that met one said `log-invalid` or `log-replaced` and pointed to
  `rebuild-log`, a new copy or a new Hub, although nothing was damaged. The line
  now first says to check the disk and run the command once more, and to take the
  step that it names only if it says the same again. The codes, the steps and
  what is refused stay as they are. **Consumer action:** none.
