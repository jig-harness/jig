---
release:
  plugin: minor
  harness: minor
---

`do-item` and `followup` run their scripts from the installed standalone harness, which proves that no hub manages a repository right before it publishes there.

### Changed

- **Breaking:** The scripts of `do-item` (the tracker operations, the pull-request plan, the routing) and of `followup` are in the [standalone harness](../GLOSSARY.md#standalone-harness), not in the plugin. The two skills, and the skills that use the tracker, start them through the plugin's launcher with `skill do-item <script>` or `skill followup <script>`. Scripts keep their arguments and exit codes. The release report from `followup release` shows the plugin version as unknown until the changelog scripts move (#3719). No file is left at the old paths. The launcher refuses Windows for now, so neither skill, nor any step of another skill that uses their scripts, runs there. **Consumer action:** required at machine, instructions. No release of the harness is published yet: until one is, stay on `main`'s release. Then install the harness, and state in `~/.jig/harness/registries.json` where each owner's registry is, or that the owner has none. In runbooks and scripts, replace a path such as `do-item/scripts/tracker.ts` with the launcher's `skill do-item tracker`. **Detect:** `text:do-item/scripts`, `text:followup/scripts`.
- **Breaking:** Right before a script publishes (a push, a comment, a label, a tracker write) it proves again, on fresh reads of GitHub, that every repository the write reaches is managed by no hub. It fails with `authority-unverified` and sends nothing when one became managed after the run started, or when this cannot be shown ([what counts as proof](../packages/README.md#without-a-hub)). Nothing can show it for Linear, Jira or a GitHub project board yet, so writes to them are always refused; reads work. **Consumer action:** required at machine. An organization's repository needs an explicit `unmanaged` record in its registry, and a personal account its own token with the whole `repo` scope. A team on Linear, Jira or a project board stays on `main`'s release for pickups and follow-ups.
- The template for the [deferral check](../modules/M4-docs-governance/README.md) reads issue states from `packages/harness/src/skills/do-item/issue-states.ts` in its checkout of Jig, so a job needs no installed harness. **Consumer action:** required at configuration. Update the path in a workflow copied from the template when it moves to this release. **Detect:** `text:do-item/scripts/tracker.ts issue-states`.
