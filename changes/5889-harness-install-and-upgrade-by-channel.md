---
release:
  harness: minor
---

### Added

- A machine can now follow a release channel: one command downloads a newer
  release, checks it and switches to it. `jig upgrade` takes the newest one of
  the channel, `jig upgrade <number>` that release, and `--channel` moves the
  machine to `stable` or `latest`.
- A script for Linux and macOS installs `jig` without a clone. It checks the
  release before anything of it runs, asks before it changes what was there, has
  Claude Code and Codex add the plugin, and runs one skill at the end. It comes
  with the first published release.
- A machine trusts two keys from its first day, and follows a change of keys by
  itself. A release that was withdrawn is never installed, and `jig doctor` says
  so when the installed one was.
- `jig` says when it has not heard of withdrawn releases for more than 14 days,
  and goes on working.

### Changed

- `jig uninstall --machine --yes` also removes the Bun that the install script
  brought.
