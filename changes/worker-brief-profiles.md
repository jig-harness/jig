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

### Changed

- Host-local files (brief profiles, `priorities.local.yaml` and the other
  files a host keeps beside its machine file) are refused when the path
  passes through a symbolic link that Git tracks, that another user owns, or
  that sits in a directory someone else may write, and a missing file under
  such a link is no longer read as absent. A file Git tracks is refused when
  any enclosing working tree tracks it, not only the nearest, and a file
  beneath a `.git` entry Git cannot open, such as a broken nested repository,
  is refused too. On Windows, a missing file beneath a symbolic link or
  junction is refused.
