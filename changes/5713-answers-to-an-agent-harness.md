---
release:
  harness: minor
---

### Added

- An agent's session reads what its person answered in Jig, in the order in which
  they did it, with `jig topic read answers --lead <name>`. It prints the answers,
  the changed ones and the person's own words, and then tells the Hub that the
  session has them. `jig topic read resume` counts what no session has read yet.
  **Consumer action:** none.
