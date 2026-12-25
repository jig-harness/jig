---
release: patch
---

### Fixed

- Interactive Codex commands now take their reasoning effort as `--effort <LEVEL>` on Codex 0.180.0 or later, like headless passes, so Codex no longer warns that `-c model_reasoning_effort` is deprecated. A launch whose caller gives no Codex version now reads it from the executable's `--version`, and an isolated Codex launch without a recorded client version reads it inside its isolation; Codex 0.159.0 to 0.179.0 and an executable whose version cannot be read keep the `-c` override, and a launch with no effort still passes none. **Consumer action:** none.
