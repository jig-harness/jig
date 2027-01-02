---
release:
  harness: patch
---

### Fixed

- A test run that ends normally no longer leaves a registration in the
  machine's test fixture registry. The registry filled up with ended runs, and
  at its limit whole test files failed before their first test.
- A full test fixture registry, or one whose lock another process holds, no
  longer fails test files. The run prints one line with the count, the limit and
  the command to run, and its scratch stays report-only.
- One `jig gc` run now covers a full test fixture registry instead of at most
  10,000 registrations. `jig doctor gc` and the scheduled run now also report a
  registry that is at its limit, not only one above it.
