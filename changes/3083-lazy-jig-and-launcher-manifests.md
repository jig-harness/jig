---
release: patch
---

### Changed

- Lazy-loaded `plugin/jig.ts` subcommand parsers and component implementations (including `dispatch run` bypassing Optique and withheld `upgrade --scheduled` ticks skipping component/harness imports), cutting single-command and `--help` startup latency by 6–10× and peak memory usage by 40–70%. **Consumer action:** none.
- Updated `plugin/runtime/launcher.ts`, `plugin/runtime/released-copy.ts`, and `plugin/runtime/doctor.ts` to read Claude Code (`installed_plugins.json`, `known_marketplaces.json`) and Codex (`config.toml`, single-version plugin cache and marketplace clone) local metadata directly before falling back to `<tool> plugin list --json` / `marketplace list --json`, eliminating multi-second agent-CLI spawns on every `jig` invocation and scheduled timer run while preserving all release-integrity and checkout-boundary checks. **Consumer action:** none.
