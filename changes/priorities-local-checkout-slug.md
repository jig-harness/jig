---
release:
  harness: patch
---

### Fixed

- `validate --local` in the [priorities skill](../plugin/skills/priorities/README.md) now recognises the repository by the checkout's real slug as well as by its repository record's scope (resolving both existing and missing references against that record), and reports when repository identity is unavailable instead of declaring references to other scopes valid.
