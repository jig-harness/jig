---
release:
  harness: minor
  hub: minor
---

### Added

- A host configuration may give Hub workers brief guidance by model family and stage (`guidance.families` and `guidance.stages`). Claude Code and Codex receive it as system instructions; other harnesses are not given it. The launch route records the text's digest, and `model-performance` compares runs by it. **Consumer action:** none.
