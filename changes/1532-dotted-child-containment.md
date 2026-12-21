---
release: patch
---

### Fixed

- A file or folder whose name begins with two dots, such as `..notes/`, now
  counts as inside its repository or root. Before, it was treated as outside:
  the [M15](../modules/M15-contracts-errors/README.md) reference gates
  `count-unbounded-inputs.ts` and `check-no-migration-edits.ts` refused a
  contract or migrations directory under it, the audit's configuration report
  printed the file's absolute path, the docs index dropped a `related:` entry
  starting with `/` that named it, `fix-ci`'s base probe refused a JUnit report
  under it, and `work-batch` kept such a path absolute. Only a real parent
  path (`..` itself or one starting with `../`) now counts as outside.
