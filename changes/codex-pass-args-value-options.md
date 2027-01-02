---
release:
  harness: patch
---

### Fixed

- `drive.codex_pass_args` now knows the value-taking options Codex 0.180.0 lists on `codex exec`, including `--effort`, `--service-tier`, `--verbosity`, `--reasoning-summary`, `--web-search`, `--approvals-reviewer`, `--env`, `--remote` and `--remote-auth-token-env`: a list that ends in one is refused, naming the option that needs its value, and a list that gives it its value is accepted instead of refusing the value as the drive's prompt. The check reads a static list without a Codex version, so it accepts these options rather than refusing them by version; `--effort` needs Codex 0.180.0 or later, which 0.159.0 to 0.179.0 refuse.
