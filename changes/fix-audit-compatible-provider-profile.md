---
release: patch
---

### Fixed

- The audit skill's test of the compatible provider profile contract no longer pins the field's unreleased `since` value, which the release step replaces with the released version. Its suite passes again after a release. **Consumer action:** none.
