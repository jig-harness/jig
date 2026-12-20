---
release: minor
---

The scripts of eight review and delivery skills now run from the installed standalone harness, which proves that a repository is not managed by a hub before each write.

### Changed

- **Breaking:** The scripts of `resolve-review-comments`, `resolve-conflicts`, `review`, `fix-ci`, `change-areas`, `changelog`, `reflect` and `review-reflections` are in the standalone harness, and the plugin keeps the skills' texts. A skill starts one with `runtime/standalone-harness.ts -- skill <skill> <script>`; options, output and exit codes are unchanged. Without an installed harness that verifies, the launcher exits 4 and says how to repair it. **Consumer action:** required at machine, instructions. Install the standalone harness before updating the plugin, and replace each path to a script of these skills in hooks, jobs and runbooks with the [harness command](https://github.com/jig-harness/jig/blob/main/plugin/README.md#the-standalone-harness). **Detect:** `text:resolve-review-comments/scripts/`, `text:resolve-conflicts/scripts/`, `text:review/scripts/`, `text:fix-ci/scripts/`, `text:change-areas/scripts/`, `text:changelog/scripts/`, `text:reflect/scripts/`, `text:review-reflections/scripts/`.
- **Breaking:** A script of these skills publishes only where the harness proves, on fresh reads before each write, that the repository is not managed by a hub. It refuses with `authority-unverified` otherwise, and also for a write to a Linear or Jira project, which nothing ties to a registry yet. **Consumer action:** required at machine. Name the registries of your hubs in `~/.jig/harness/registries.json`, or write `{"registries":[]}` where there are none. File deferred findings by hand where the tracker is Linear or Jira.
- **Breaking:** A repository that composes its own change-area resolver imports the modules from `shared/change-areas/` in the plugin; `skills/change-areas/scripts/lib/` is gone. **Consumer action:** required at configuration. Change the import paths as the [change-areas README](../plugin/skills/change-areas/README.md) shows. **Detect:** `text:change-areas/scripts/lib`.
- The seed review lenses are in `shared/review-lenses/lenses/` in the plugin.

### Added

- `jig run` of the standalone harness also runs `resolve-review-comments`, `resolve-conflicts`, `review`, `fix-ci`, `change-areas`, `changelog`, `reflect` and `review-reflections` on work no hub manages.
