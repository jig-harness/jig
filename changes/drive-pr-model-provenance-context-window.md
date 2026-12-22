---
release: patch
---

### Fixed

- Printed `drive-pr` re-arm and takeover commands no longer bake a synthesized
  default model into the pass command (and carry `--pass-model` before `--`
  when set), so re-arming preserves whether the original pass command pinned a
  model instead of mistaking a synthesized default for a provider pin on later
  CI-repair passes. They also set `DRIVE_PR_ROUTING_STAGE` when the drive ran
  as a routing stage, so a copied command resolves its models through the same
  row of `routing.stages`.
- `drive-pr` now enforces the declared context-window model check
  (`CLAUDE_CODE_MAX_CONTEXT_TOKENS` against `JIG_PROVIDER_MODEL` or the pass
  command's own model) at driver startup before any ordinary review pass runs,
  and `repairCommand()` no longer bypasses that check when `--pass-model` is
  set. The check reads Claude Code passes only: a Codex or OpenCode drive that
  inherits the variable from a Claude Code session is not refused for it.
