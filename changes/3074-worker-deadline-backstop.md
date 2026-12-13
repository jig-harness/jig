---
release: patch
---

### Changed

- `jig worker run` now states each brief's timeout the way every headless
  session Jig starts states its deadline: one line after the brief gives the
  timeout in force for that brief (`--timeout`, the role's `timeout` or
  `workers.default_timeout`, as resolved) as an accurate duration and end
  time in UTC, and says it is a backstop against a stuck worker, not a budget
  to pace the work against. The line moved from the preamble to the end of the
  prompt, so the preamble and a brief several workers share stay a prefix the
  provider's prompt cache can reuse. **Consumer action:** none.
