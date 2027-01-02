---
release:
  harness: minor
  hub: minor
---

### Added

- Use Codex beside Claude Code on a host of the hosted Hub. Each entry of
  `runners` names its `kind`, model and sign-in. The host skips a runner whose
  limit is reached or whose sign-in failed until it can work again, and says so
  in its journal and in Work. The label `runner:<name>` on an issue chooses its
  runner. Work shows which agent and model ran each attempt. Codex needs a
  harness that runs it for a dispatcher. **Consumer action:** none.
