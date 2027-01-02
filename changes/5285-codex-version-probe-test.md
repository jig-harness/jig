---
unreleased: "tests-only, no user-facing behavior changed"
---

### Changed

- The plugin's tests now hold that a Codex which prints its version and then
  fails has no version, so a headless pass keeps the `-c` override for the
  effort. How Codex is launched does not change.
