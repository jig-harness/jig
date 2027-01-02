---
release:
  plugin: minor
---

### Changed

- The `0.324.0` advisory for tracker refusal exit codes is replaced by the required action in `jig` (`harness-v0.500.0`): update any runbook or script that treats exit `2` from `jig skill do-item tracker` (or `tracker.ts`) as a refusal to read exit `3` instead. **Consumer action:** retracts 0.324.0#cf1afc07.
