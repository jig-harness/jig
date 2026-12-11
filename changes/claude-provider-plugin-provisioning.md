---
release: patch
---

### Fixed

- Provisioned the running Jig plugin (`jig@jig`) in claimed `claude-code` provider-account profiles (`CLAUDE_CONFIG_DIR`) before dispatched stages start, registering `plugins/installed_plugins.json`, `plugins/known_marketplaces.json`, `plugins/marketplaces/jig/.claude-plugin/marketplace.json` and `settings.json` (`enabledPlugins`), keeping upgrades in sync and pruning stale cached versions under `plugins/cache/jig/jig/`, while preserving fail-closed ownership and refusing to overwrite unmanaged operator files. `/jig:*` slash commands and consumer plugin-discovery hooks (`claude plugin list --json`) now resolve inside isolated Claude Code provider profiles without exposing the host's `~/.claude`. **Consumer action:** none.
