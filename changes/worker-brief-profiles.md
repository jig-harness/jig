---
release: minor
---

### Added

- Hosts can give `jig worker` extra instructions from a text file for a role or
  a group of models. A role's instructions take precedence when both match.
  When a profile applies, it sets the citation rules and gets its own section
  in the prompt. Other runs keep the default request for `file:line`
  citations. `profile: null` in `dispatch.local.yaml` clears an inherited
  profile.
- A profile is read as the host's own file: Jig refuses one a checkout
  tracks or another user may change, an empty one, invalid UTF-8, a NUL byte,
  one over 64 KiB, and a brief whose prompt no longer fits one process
  argument.
