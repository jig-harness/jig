---
release: minor
---

The review and delivery skills' scripts now run from the installed standalone harness, which proves that a repository is not managed by a hub before each write.

### Changed

- **Breaking:** The scripts of `resolve-review-comments`, `resolve-conflicts`, `review`, `fix-ci`, `change-areas`, `changelog`, `reflect` and `review-reflections` are in the standalone harness, and the plugin keeps the skills' texts. A skill starts one with `runtime/standalone-harness.ts -- skill <skill> <script>`; supported script arguments and output follow the captured release. Without an installed harness that verifies, the launcher exits 4 and says how to repair it. **Consumer action:** required at machine, instructions. Stay on the earlier plugin release until a compatible signed harness is available. Install the tested set and run `jig doctor` before using the moved skills, and replace each path to a script of these skills in hooks, jobs and runbooks with the [harness command](https://github.com/jig-harness/jig/blob/main/plugin/README.md#the-standalone-harness). **Detect:** `text:resolve-review-comments/scripts/`, `text:resolve-conflicts/scripts/`, `text:review/scripts/`, `text:fix-ci/scripts/`, `text:change-areas/scripts/`, `text:changelog/scripts/`, `text:reflect/scripts/`, `text:review-reflections/scripts/`.
- **Breaking:** A script of these skills publishes only where the harness proves, on fresh reads before each write, that the repository is not managed by a hub. A `jig run` may publish only to repositories identified when it started. It refuses with `authority-unverified` otherwise, and also for writes to Linear, Jira, Notion and external reflection stores without an authority binding. **Consumer action:** required at machine. Name each owner's registry in `~/.jig/harness/registries.json`. Only your own account can go under `ownersWithoutRegistry` instead. An organization's repository needs an explicit `unmanaged` record in its registry. File deferred findings by hand where the tracker is Linear or Jira.
- **Breaking:** A repository that composes its own change-area resolver imports the modules from `shared/change-areas/` in the plugin; `skills/change-areas/scripts/lib/` is gone. **Consumer action:** required at configuration. Change the import paths as the [change-areas README](../plugin/skills/change-areas/README.md) shows. **Detect:** `text:change-areas/scripts/lib`.
- The seed review lenses are in `shared/review-lenses/lenses/` in the plugin.

### Added

- `jig run` of the standalone harness also runs `resolve-review-comments`, `resolve-conflicts`, `review`, `fix-ci`, `change-areas`, `changelog`, `reflect` and `review-reflections` on work no hub manages.
