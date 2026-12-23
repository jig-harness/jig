---
release: patch
---

### Fixed

- `validate --local` in the [priorities skill](../plugin/skills/priorities/README.md) now recognises the repository by the checkout's real slug as well as by its repository record's scope, so an individual record that references that repository's objectives cannot pass when the record lacks them.
