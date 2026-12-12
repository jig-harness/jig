---
release: patch
---

### Changed

- Reused one TypeScript 7 service and memoized unchanged single-file programs across `drive-pr` terminal-state consistency tests (`plugin/skills/drive-pr/__tests__/`) while retaining subprocess-boundary checks in the protocol gate and dispatcher tests. **Consumer action:** none.
