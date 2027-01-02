---
release:
  plugin: minor
  harness: minor
---

The scripts of `/jig:drive-pr` now run from the installed standalone harness, and the plugin keeps the skill's text only.

### Changed

- **Breaking:** `/jig:drive-pr` runs its scripts from the [standalone harness](../GLOSSARY.md#standalone-harness), and so does every other skill that starts one of them. The plugin holds none of them, and no forwarding file is left. The skill texts start a script through the trusted runtime configuration as `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr <script>`, with the same script names, options and exit codes as before. The local loop, `drive-local`, needs no hub, dispatcher or marketplace: it runs in the foreground and installs no scheduled job. The compatible standalone-harness release must be published before the plugin version that carries this change ships, so an ordinary plugin upgrade never leaves a machine without the drive commands. **Consumer action:** required at machine, instructions. Install the harness, and in runbooks, hooks and permission rules replace a path into the plugin's `skills/drive-pr/scripts/` with the harness form of the same script. **Detect:** `text:drive-pr/scripts/`.
- Before one of these scripts pushes, comments, labels, resolves a thread or merges, it proves again, on a fresh read of the forge, that no hub manages the repository. When it cannot, it refuses with `authority-unverified` and publishes nothing.
- A skill's script runs in another directory with `skill --cwd <directory> <skill> <script>`.
