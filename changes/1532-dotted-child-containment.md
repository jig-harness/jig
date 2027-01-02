---
release:
  harness: patch
---

### Fixed

- A file or folder whose name begins with two dots, such as `..notes/`, now
  counts as inside its repository or root. Before, it was treated as outside:
  the [M15](../modules/M15-contracts-errors/README.md) reference gates
  `count-unbounded-inputs.ts` and `check-no-migration-edits.ts` refused a
  contract or migrations directory under it, the audit's configuration report
  printed the file's absolute path, the docs index dropped a `related:` entry
  starting with `/` that named it, `fix-ci`'s base probe refused a JUnit report
  under it, and `work-batch` kept such a path absolute. A path now counts as
  outside only when its first segment, split at the platform's separator, is
  `..` itself, or when the relative path is still absolute, as for a file on
  another Windows drive.
- On Linux and macOS, where a backslash is part of a file name, the M15
  reference gates and `work-batch` keep it when they turn a path into a
  repository-relative one, instead of reading it as a folder separator. The
  audit's configuration report names a file outside the repository by its
  absolute path even when `JIG_OVERLAY` gives a relative one.
