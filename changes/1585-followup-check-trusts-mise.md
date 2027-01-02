---
release:
  harness: patch
---

### Fixed

- A repository arm's `check_command` in `/jig:followup` now runs when the
  repository tracks a `mise.toml` and the host provides its tools through
  mise shims. Before, the command ran in a copy of the integration branch's
  files that mise had never been told to trust, so every shimmed tool it
  started (`bun`, `python3`, …) refused to run and the arm was recorded
  `unread`. The command now trusts the copy's mise configuration, the same
  files the repository's own checkout holds, by adding the copy to
  `MISE_TRUSTED_CONFIG_PATHS` beside every directory mise already trusts,
  whether through that variable or its global or system
  `trusted_config_paths`, so a tool the command starts elsewhere stays
  trusted. Where mise cannot say which directories it trusts, or a path
  holds the list's separator (`:`, `;` on Windows), the copy is not trusted.
  A repository that set `MISE_IGNORED_CONFIG_PATHS` or left the copy in its
  check command to work around this can drop the workaround.
