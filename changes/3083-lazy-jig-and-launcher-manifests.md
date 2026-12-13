---
release: patch
---

### Changed

- Lazy-loaded `plugin/jig.ts` subcommand parsers and component implementations (including `dispatch run` bypassing Optique and withheld `upgrade --scheduled` ticks skipping component/harness imports), cutting single-command and `--help` startup latency by 6–10× and peak memory usage by 40–70%. **Consumer action:** none.
- Updated `plugin/runtime/launcher.ts`, `plugin/runtime/released-copy.ts`, and `plugin/runtime/doctor.ts` to read Claude Code (`installed_plugins.json`, `known_marketplaces.json`) metadata and Codex marketplace metadata locally before falling back to `<tool> plugin list --json` / `marketplace list --json`. Codex still uses `codex plugin list --json` to identify its active plugin version because its local configuration does not record that selection. Release-integrity and checkout-boundary checks remain in place. **Consumer action:** none.
