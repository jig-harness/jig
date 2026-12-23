---
release: patch
---

### Fixed

- A headless Codex launch on Codex 0.180.0 or later now names its reasoning effort with `codex exec --effort`, so Codex no longer warns that `-c model_reasoning_effort` is deprecated. Codex 0.159.0 to 0.179.0, a launch whose Codex version Jig cannot tell, and interactive sessions keep the `-c` override, which those take. An isolated launch still sends `max` as `xhigh`. `drive.codex_pass_args` also accepts `--effort <level>`.
