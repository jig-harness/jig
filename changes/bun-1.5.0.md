---
release: patch
---

### Changed

- Jig tests with Bun 1.5.0: `jig doctor` checks against Bun 1.5.0, the `changelog` skill's GitHub Action installs it, the hub's `Containerfile` pins it, and the vendored Optique bundle and dashboard page are rebuilt under Bun 1.5.0. **Consumer action:** advised at machine. Upgrade Bun to 1.5.0 with `bun upgrade` or your version manager so `jig doctor` passes and machines match the tested runtime.
