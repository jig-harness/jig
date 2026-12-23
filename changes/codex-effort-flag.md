---
release: patch
---

### Fixed

- An isolated Codex launch on Codex 0.180.0 or later now names its reasoning effort with `codex exec --effort`, so Codex no longer warns that `-c model_reasoning_effort` is deprecated; the candidate check of a new Codex runs the same command. Codex 0.159.0 to 0.179.0, which refuse `--effort`, and a launch whose Codex version Jig cannot tell keep the `-c` override, and `max` still goes out as `xhigh`. A headless pass takes `--effort` only when its caller names a Codex version of 0.180.0 or later, and an interactive session keeps the override, since its `codex` takes no `--effort`.
