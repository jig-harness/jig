---
release:
  harness: minor
---

### Added

- The [standalone harness](../GLOSSARY.md#standalone-harness) now manages
  checked agent client updates on a Hub host (`jig clients update`,
  `rollback`, `prune`, `status`, `install-timer`, `uninstall-timer`). Each new
  Claude Code, Codex or Antigravity client is fetched into a new versioned
  folder, verified against its publisher's checksum or signature (and refused
  without it), and checked before switching between attempts: sign-in status
  without reaching the desktop keyring, harness settings acceptance, real
  bubblewrap isolation (no outside writes and no network hosts beyond the
  allow-list), and a read-only smoke review run. Superseded versions stay for
  one-command rollback and prune after a configurable retention window without
  touching active, rollback or in-flight attempt versions; each managed attempt
  records its client version. Off until `jig clients install-timer --yes`. Only
  Claude Code's publisher signature is always checked; see
  [what each checksum proves](../packages/README.md#agent-clients-update-themselves).
  **Consumer action:** none.
